// orchstr is the loop composition; wires clock + kernel, registers update/render and optional systems
// owns clock, kernel, world reference and the seeded random stream; mediates clock ticks to kernel dispatch
// owns wiring only; no time, state, or rendering beyond wiring

// CONTRACT: createOrchestrator(options) -> { start, stop, pause, resume, step, restart, dispose, disposed, paused, stats,
//   inspect, trace, timeline, onReport, reports, recordPhase, world, kernel, clock, random, monitor }

// INVARIANTS
// orchestrator does not schedule; it delegates to the kernel
// update runs catchUpSteps times per dispatch; render runs once
// paused reflects the clock's paused state live
// orchestrator owns no time, state, or rendering beyond wiring
// state snapshots are optional; game owns state shape and interpolation
// world is an open capability bag passed in by the game; orchestrator does not construct it
// clock.onTick is mediated: orchestrator receives ticks and calls kernel.dispatch(ctx, world)
// every dispatch ctx carries random, one seeded stream owned here; time reaches systems only through ctx
// deterministic (default true) seeds from options.seed ?? 1; deterministic: false seeds from platform entropy
// strict (default = deterministic) warns once per orchestrator when update-phase code calls Math.random or Date.now
// strict never changes a returned value; it only reports, and the globals are restored when the update phase exits
// every orchestrator has a monitor, given or its own (only its own is disposed; a given one gets its sources back)
// the clock, the kernel, every world member and every system are its sources, by name
// stats() is the monitor's snapshot { clock, kernel, ...world }; inspect() adds diagnostics, toggles, live options
// every report reaches the monitor; onError gets each error diagnostic as one record, whatever raised it
// strict-mode warnings are reported as strict and still go to onWarn when given
// trace(frames) turns span recording on; timeline() is { frames, diagnostics }, both from the traced window
// timeline() is { frames, diagnostics }: the kernel's spans plus the diagnostics raised inside the traced window
// every dispatch ctx is { ...clockCtx, random }; seed, deterministic, strict, onWarn configure it (see Determinism)
// update(delta, world) and render(blend, world) become kernel systems "update" (order 0) and "render"; input likewise
// state adds "snapshot" (order -1000) and "interpolate" (presentation) systems
// start and restart take every snapshot once first (state and each beginFrame): a first frame that runs no update
// blends from the world as the game set it up, not as it was created
// capabilities in world and systems auto-register: beginFrame at -1000, tick at order, interpolate at interpolateOrder
// a capability found twice registers once (deduplicated by reference)
// single goal: compose clock + kernel + world into a runnable loop and expose them
// each clock tick dispatches the kernel once and records its update and render times back into the clock

import { createClock } from "./clock.js";
import { createKernel } from "./kernel.js";
import { createRandom, freshSeed } from "./random.js";
import { defineFactory, finishApi, reporter } from "./factory.js";
import { createMonitor } from "./monitor.js";

const guards = [];      // active strict guards, innermost last

let realRandom = null;  // Math.random saved while any guard is active
let realDateNow = null; // Date.now saved while any guard is active

// report a nondeterministic call to the innermost guard, once per guard and source
function flag(source) {
  const guard = guards[guards.length - 1];
  if (!guard || guard.seen.has(source)) return;
  guard.seen.add(source);
  guard.warn(source + " called during the update phase; use ctx.random or ctx time for determinism");
}

// patch Math.random and Date.now while an update phase runs
function enterGuard(guard) {
  if (guards.length === 0) {
    realRandom = Math.random;
    realDateNow = Date.now;
    Math.random = () => { flag("Math.random"); return realRandom(); };
    Date.now = () => { flag("Date.now"); return realDateNow(); };
  }
  guards.push(guard);
}

// restore the globals when the outermost guard exits
function exitGuard(guard) {
  const at = guards.lastIndexOf(guard);

  if (at >= 0) guards.splice(at, 1);

  if (guards.length === 0 && realRandom) {
    Math.random = realRandom;
    Date.now = realDateNow;
    realRandom = null;
    realDateNow = null;
  }
}

// returns the public control surface for the orchestrator
export function createOrchestrator(options) {

  options ??= {};

  // systems fn validation
  if (typeof options?.update !== "function") throw new TypeError("orchestrator requires an update function");
  if (typeof options?.render !== "function") throw new TypeError("orchestrator requires a render function");

  // set world
  const update = options.update;
  const render = options.render;
  const systems = options.systems ?? [];
  const state = options.state;                         // optional: { current, previous, clone?, copy?, interpolate? }
  const world = options.world ?? {};
  const deterministic = options.deterministic ?? true;
  const strict = options.strict ?? deterministic;

  if (typeof deterministic !== "boolean") throw new TypeError("deterministic must be a boolean");
  if (typeof strict !== "boolean") throw new TypeError("strict must be a boolean");

  const random = createRandom(deterministic ? (options.seed ?? 1) : freshSeed());
  const report = reporter("orchstr");

  if (options.onWarn !== undefined && typeof options.onWarn !== "function") throw new TypeError("onWarn must be a function");

  // a strict warning is a diagnostic, and still reaches onWarn
  const warn = (message) => {
    report.warning("strict", message);
    try { options.onWarn?.(message); } catch (error) { report.error("hook", error, { hook: "onWarn" }); }
  };
  const guard = { seen: new Set(), warn };

  // state validations
  if (state) {
    if (typeof state.clone !== "function" && typeof state.copy !== "function") {
      throw new TypeError("state requires clone or copy");
    }
    if (typeof state.copy === "function" && (state.previous == null || state.previous === state.current)) {
      throw new TypeError("state.previous must be distinct from state.current when using copy");
    }

    if (state.previous == null) {
      state.previous = typeof state.clone === "function" ? state.clone(state.current) : state.current;
    }
  }

  // validate existing/reserved system
  const reserved = new Set(["input", "snapshot", "update", "interpolate", "render"]);
  const seenIds = new Set();

  for (const system of systems) {
    if (reserved.has(system?.id)) throw new TypeError("reserved system id: " + system?.id);
    if (seenIds.has(system?.id)) throw new TypeError("duplicate system id: " + system?.id);
    seenIds.add(system?.id);
  }

  // create clock and kernel
  if (options.onError !== undefined && typeof options.onError !== "function") throw new TypeError("onError must be a function");
  const clock = createClock({ ...options, onError: undefined });

  // a game may bring its own monitor, to hand to a profiler or add toggles before the loop exists
  const ownsMonitor = !options.monitor;

  // where the clock is: { frame, step }, stamped on every diagnostic
  const ticks = () => { const c = clock.stats(); return { frame: c.frame, step: c.totalSteps }; };
  const monitor = options.monitor ?? createMonitor({ ticks });
  if (!ownsMonitor && !monitor.stats().stamped) monitor.setTicks?.(ticks);
  const added = [];                                                        // sources this orchestrator added to the monitor

  // one error path: every error-kind diagnostic reaches onError once
  if (options.onError) monitor.onDiagnostic((d) => { if (d.kind === "error") options.onError(d); });

  const kernel = createKernel({
    budgetMs: options.budgetMs,
    onOverrun: options.onOverrun,
    now: options.now,
    stepTime: clock.stepTime,
    pause: () => clock.pause(),
    onPhase: strict ? (phase, edge) => {
      if (phase !== "update") return;
      if (edge === "enter") enterGuard(guard);
      else exitGuard(guard);
    } : undefined,
  });

  // mediate clock ticks to kernel dispatch
  const unsubscribe = clock.onTick((ctx) => {
    const timings = kernel.dispatch({ ...ctx, random }, world);
    if (timings.updateTime !== null) clock.recordPhase("update", timings.updateTime);
    clock.recordPhase("render", timings.renderTime);
  });
  if (typeof unsubscribe !== "function") throw new TypeError("clock.onTick must return an unsubscribe function");

  // optional input normalization phase
  if (typeof options.input === "function") {
    kernel.register({
      id: "input",
      phase: "input",
      order: 0,
      tick: (ctx, w) => options.input(ctx, w),
    });
  }

  // every snapshot the loop takes before a step, taken once more by settle() before the first frame
  const snapshots = [];

  // optional state snapshot before each simulation step
  if (state) {
    // copy the current state into the previous one
    const takeState = () => {
      if (typeof state.copy === "function") {
        state.copy(state.previous, state.current);
      } else {
        state.previous = state.clone(state.current);
      }
    };
    snapshots.push(takeState);
    kernel.register({ id: "snapshot", phase: "update", order: -1000, tick: takeState });
  }

  // auto-register full capability lifecycle from world capabilities
  // (beginFrame at -1000, tick in update phase, interpolate in presentation)
  // deduplicated against options.systems by capability reference
  const autoRegisteredCaps = new Set();
  const registeredIds = new Set();

  // register one capability's lifecycle once, deduped by reference
  function autoRegisterCapability(key, cap) {
    if (cap == null || typeof cap !== "object" || autoRegisteredCaps.has(cap)) return;

    // a capability registers up to three systems: beginFrame, tick and interpolate
    let registered = false;

    const reserved = new Set(["input", "snapshot", "update", "interpolate", "render"]);

    // beginFrame runs first in update
    if (typeof cap?.beginFrame === "function") {
      const id = key + "-begin-frame";
      if (registeredIds.has(id) || reserved.has(id)) throw new TypeError("duplicate/reserved system id: " + id);
      kernel.register({ id, phase: "update", order: -1000, tick: (ctx, w) => cap.beginFrame() });
      snapshots.push(() => cap.beginFrame());
      registeredIds.add(id);
      registered = true;
    }

    // tick runs in its own phase and order
    if (typeof cap?.tick === "function") {
      // prefer cap.id for matching, but avoid reserved and collisions
      let id = (typeof cap?.id === "string" && cap.id !== "" && !reserved.has(cap.id) && !registeredIds.has(cap.id)) ? cap.id : (key + "-tick");
      if (registeredIds.has(id) || reserved.has(id)) throw new TypeError("duplicate/reserved system id: " + id);

      kernel.register({
        id,
        phase: (typeof cap?.phase === "string") ? cap.phase : "update",
        order: (typeof cap?.order === "number") ? cap.order : 0,
        tick: (ctx, w) => cap.tick(ctx, w),
      });
      registeredIds.add(id);

      registered = true;
    }

    // interpolate runs in presentation with the blend
    if (typeof cap?.interpolate === "function") {
      const id = key + "-interpolate";
      if (registeredIds.has(id) || reserved.has(id)) throw new TypeError("duplicate/reserved system id: " + id);

      kernel.register({
        id,
        phase: "presentation",
        order: (typeof cap?.interpolateOrder === "number") ? cap.interpolateOrder : ((typeof cap?.order === "number") ? cap.order : 0),
        tick: (ctx, w) => cap.interpolate(ctx.blend),
      });
      registeredIds.add(id);

      registered = true;
    }

    // remember it, so it registers once
    if (registered) autoRegisteredCaps.add(cap);
  }

  for (const [key, cap] of Object.entries(world)) autoRegisterCapability(key, cap);

  // the monitor hears and measures everything it can find, by name
  added.push(monitor.add("orchstr", { onReport: (fn) => report.on(fn) }));
  added.push(monitor.add("clock", clock));
  added.push(monitor.add("kernel", kernel));

  for (const [key, cap] of Object.entries(world)) {
    if (cap && typeof cap === "object" && (typeof cap.stats === "function" || typeof cap.onReport === "function")) added.push(monitor.add(key, cap));
  }

  for (const system of systems) {
    if (system && typeof system.id === "string" && !Object.values(world).includes(system)
      && (typeof system.stats === "function" || typeof system.onReport === "function")) added.push(monitor.add(system.id, system));
  }

  // phase ordering: systems use `order` within a phase; registration order breaks ties
  kernel.register({
    id: "update",
    phase: "update",
    order: 0,
    tick: (ctx, w) => update(ctx.stepTime, w),
  });

  const reservedIds = new Set(["input", "snapshot", "update", "interpolate", "render"]);

  for (const system of systems) {
    if (autoRegisteredCaps.has(system)) continue;
    if (typeof system?.id !== "string" || system.id === "") {
      throw new TypeError("system.id must be a non-empty string");
    }
    if (reservedIds.has(system.id) || registeredIds.has(system.id)) {
      throw new TypeError("duplicate/reserved system id: " + system.id);
    }

    if (typeof system?.beginFrame === "function") {
      const bfId = system.id + "-begin-frame";
      if (registeredIds.has(bfId) || reservedIds.has(bfId)) throw new TypeError("duplicate/reserved system id: " + bfId);
      kernel.register({ id: bfId, phase: "update", order: -1000, tick: () => system.beginFrame() });
      snapshots.push(() => system.beginFrame());
      registeredIds.add(bfId);
    }

    registeredIds.add(system.id);
    kernel.register(system);

    if (typeof system?.interpolate === "function") {
      const interpId = system.id + "-interpolate";
      if (registeredIds.has(interpId) || reservedIds.has(interpId)) throw new TypeError("duplicate/reserved system id: " + interpId);

      kernel.register({
        id: interpId,
        phase: "presentation",
        order: typeof system.interpolateOrder === "number" ? system.interpolateOrder : (typeof system.order === "number" ? system.order : 0),
        tick: (ctx) => system.interpolate(ctx.blend),
      });
      registeredIds.add(interpId);
    }
  }

  // optional interpolation before render
  if (state && typeof state.interpolate === "function") {
    kernel.register({
      id: "interpolate",
      phase: "presentation",
      order: 0,
      tick: (ctx, w) => state.interpolate(ctx.blend),
    });
  }

  // registers render
  kernel.register({
    id: "render",
    phase: "render",
    order: 0,
    tick: (ctx, w) => render(ctx.blend, w),
  });

  let disposed = false;

  // the clock's first frame may run no step, so nothing snapshots before it blends; take every snapshot now, so the first
  // frame shows the world as the game set it up, not as its entities were created
  function settle() {
    for (const take of snapshots) take();
  }

  const api = {                                                         // public control surface
    start: () => { settle(); clock.start(); },     // start the clock
    stop: () => clock.stop(),                      // stop the clock
    pause: () => clock.pause(),                    // pause the clock
    resume: () => clock.resume(),                  // resume after pause
    step: () => clock.step(),                      // advance one step without scheduling
    restart: () => { settle(); clock.restart(); }, // reset and restart
    dispose: () => {                               // stop and detach
      if (disposed) return;

      disposed = true;

      unsubscribe();

      if (ownsMonitor) monitor.dispose();
      else for (const name of added) monitor.remove(name);

      clock.dispose();
      kernel.dispose();

      if (world && typeof world.dispose === "function") world.dispose();
    },

    get paused() { return clock.paused; },   // whether clock is paused (live)
    stats: () => monitor.metrics(),          // one namespaced snapshot: clock, kernel, world
    inspect: () => monitor.inspect(),        // the monitor's view -> { metrics, diagnostics, counts, debug, options }
    trace: (frames) => kernel.trace(frames), // keep the last frames as spans; 0 stops

    timeline: () => { // traced frames and the diagnostics among them -> frame[]
      const frames = kernel.timeline();
      const from = frames[0]?.t0 ?? Infinity, to = frames.at(-1)?.t1 ?? -Infinity;
      return { frames, diagnostics: monitor.diagnostics.filter((d) => d.t >= from && d.t <= to) };
    },

    recordPhase: (phase, seconds) => clock.recordPhase(phase, seconds), // record phase timing
    world,                                                              // capability bag (passed in)
    kernel,                                                             // dispatcher (for custom registration)
    random,                                                             // the seeded stream every ctx carries
    clock,                                                              // the clock it runs on (timeScale is game speed)
    monitor,                                                            // the inspection hub: sources, toggles, diagnostics
  };

  return finishApi(api, options.signal, undefined, report);

}

defineFactory(createOrchestrator, {
  name:    "orchstr",
  tier:    "control",
  summary: "composes clock, kernel and world into one runnable loop; the clock ticks, the kernel dispatches",
  options: {
    monitor: {
      kind: "capability",
      of: "monitor",
      doc: "the inspection hub to use; one is made when absent"
    },
    world: {
      kind: "value",
      type: "object",
      doc: "capability bag; members with beginFrame, tick or interpolate are registered"
    },
    update: {
      kind: "hook",
      doc: "(delta, world) game simulation step, registered at update order 0"
    },
    render: {
      kind: "hook",
      doc: "(blend, world) game draw, registered in the render phase"
    },
    input: {
      kind: "hook",
      doc: "(ctx, world) optional input normalization step"
    },
    state: {
      kind: "value",
      type: "object",
      doc: "optional { current, previous, clone | copy, interpolate } game state pair"
    },
    systems: {
      kind: "value",
      type: "array",
      doc: "extra kernel systems { id, phase, order?, tick }"
    },
    seed: {
      kind: "value",
      type: "number|string",
      default: 1,
      doc: "seed for ctx.random when deterministic"
    },
    deterministic: {
      kind: "value",
      type: "boolean",
      default: true,
      doc: "false seeds ctx.random from platform entropy"
    },
    strict: {
      kind: "value",
      type: "boolean",
      doc: "warn on Math.random or Date.now in the update phase, default = deterministic"
    },
    onWarn: {
      kind: "hook",
      doc: "receives strict-mode warnings, also reported as strict diagnostics"
    },
    onError: {
      kind: "hook",
      doc: "receives every error-kind diagnostic as one record { kind, code, source, message, error, detail, frame, seq }"
    },
    onOverrun: {
      kind: "hook",
      doc: "receives update budget overruns"
    },
    budgetMs: {
      kind: "value",
      type: "number",
      doc: "per update step budget in ms"
    },
    now: {
      kind: "hook",
      doc: "millisecond clock shared by clock and kernel"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the orchestrator when aborted"
    },
  },
  methods: [
    "start",
    "stop",
    "pause",
    "resume",
    "step",
    "restart",
    "dispose",
    "stats",
    "recordPhase",
    "inspect",
    "trace",
    "timeline",
    "onReport"
  ],
  values: [
    "paused",
    "world",
    "kernel",
    "clock",
    "random",
    "disposed",
    "monitor",
    "reports"
  ],
  reports: [
    "strict",
    "hook"
  ]
});