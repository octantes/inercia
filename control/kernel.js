// kernel is the central communicator; knows nothing about game logic or time
// owns registration, lifecycle and dispatch; systems register themselves and kernel decides when they run

// CONTRACT: createKernel(options) -> { register, unregister, dispatch, trace, timeline, onReport, reports, dispose,
//   disposed, stats }

// RETURNS: timeline() -> [{ frame, t0, t1, phases: [{ phase, step, t0, t1, systems: [{ id, t0, t1, failed }] }] }]

// INVARIANTS
// kernel dispatches to registered systems on every call to dispatch(ctx, world)
// the kernel does not own time or time stats(); it delegates timing to the caller
// systems are game-logic agnostic attachments; fatal errors pause via the pause callback
// registration changes apply between ticks, never mid-tick; if called during a tick, they are queued
// phase order is fixed and only breaks ties within a phase
// input -> update -> presentation -> render; input, presentation and render run once per dispatch
// update runs ctx.catchUpSteps times; if it exceeds budgetMs, onOverrun is called
// kernel methods are closures, not prototype methods; no this binding required
// dispatch(ctx, world) returns { updateTime, renderTime }
// ctx passed to system ticks includes stepIndex (0-based index within catch-up loop)
// onPhase(phase, "enter" | "exit") brackets every phase run, exit guaranteed by finally; its errors are ignored
// an aborted options.signal disposes the kernel
// every phase run and system tick is timed as { calls, errors, lastMs, averageMs, maxMs, totalMs }
// the average is smoothed at 0.1, so timing state never grows with time
// an update step over budgetMs counts as an overrun, reported and pinned on the slowest system of that step
// ticks are synchronous: a tick returning a promise is reported once as async, and its rejection like a throw
// tracing is off by default; trace(frames) keeps the last frames dispatches as spans on the reports' clock
// a span is each phase run and each system tick; trace(0) stops and clears
// when tracing is off no span is built, so it costs nothing
// every failure is reported (system, async, hook, dispatch, overrun); onError and onOverrun still get theirs
// a hook that throws is reported, never rethrown
// registration, dispatch, ordering, failure handling; no clock ownership; orchestrator mediates ticks
// budget: budgetMs is per-update-step; aggregate cost is the sum across steps
// system contract: { id, phase, order?, tick(ctx, world) }; id unique, phase valid, tick function, order number
// kernel coordinates systems; it is not a service locator

import { defineFactory, finishApi, reporter } from "./factory.js";

const PHASES = ["input", "update", "presentation", "render"];

// an empty timing record
function blankTiming() {
  return { calls: 0, errors: 0, lastMs: 0, averageMs: 0, maxMs: 0, totalMs: 0 };
}

// create the kernel; registration, ordering, dispatch, and failure handling
export function createKernel(options) {

  options ??= {};

  let ticking = false;        // whether a tick is currently dispatching
  let disposed = false;       // whether kernel is disposed
  let dispatchFailure = null; // failure metadata for the current dispatch

  // callbacks and timing
  const onError = options.onError;
  const onOverrun = options.onOverrun;
  const now = options.now ?? (() => performance.now());
  const pause = options.pause ?? (() => {});
  const stepTime = options.stepTime;
  const onPhase = options.onPhase;

  // callback validations
  if (onError !== undefined && typeof onError !== "function") throw new TypeError("onError must be a function");
  if (onOverrun !== undefined && typeof onOverrun !== "function") throw new TypeError("onOverrun must be a function");
  if (typeof now !== "function") throw new TypeError("now must be a function");
  if (typeof pause !== "function") throw new TypeError("pause must be a function");
  if (onPhase !== undefined && typeof onPhase !== "function") throw new TypeError("onPhase must be a function");

  // ms budget per update phase
  const budgetMs = options.budgetMs === undefined
    ? (stepTime ? stepTime * 1000 * 0.8 : null)
    : options.budgetMs;
  if (budgetMs !== null && (!Number.isFinite(budgetMs) || budgetMs < 0)) {
    throw new TypeError("budgetMs must be a non-negative finite number");
  }

  const systems = new Map(); // id -> system descriptor
  const pending = [];        // registrations applied after tick

  let schedule = null; // cached phase schedule, rebuilt on registration change

  let updateTime = 0;     // accumulated update phase seconds this dispatch
  let renderTime = 0;     // accumulated render phase seconds this dispatch
  let dispatches = 0;     // completed dispatch calls
  let errors = 0;         // system errors reported
  let overruns = 0;       // update steps over budget
  let lastOverrun = null; // { phase, ms, budget, system, systemMs } of the latest overrun

  const phaseTimes = Object.fromEntries(PHASES.map((p) => [p, blankTiming()]));
  const warnedAsync = new Set(); // systems already reported for returning a promise
  const report = reporter("kernel");

  const timings = new Map(); // system id -> timing record
  const traced = [];         // the kept dispatches, oldest first

  let traceFrames = 0;  // dispatches kept as spans; 0 is off
  let tracing = null;   // the dispatch being traced
  let phaseSpan = null; // the phase run being traced

  // notify the phase hook without letting it break dispatch
  function phaseEdge(phase, edge) {
    if (!onPhase) return;
    try {
      onPhase(phase, edge);
    } catch (error) {
      report.error("hook", error, { hook: "onPhase", phase, edge });
    }
  }

  // add one measured run to a timing record
  function time(record, ms, failed) {
    record.calls += 1;
    if (failed) record.errors += 1;
    record.lastMs = ms;
    record.totalMs += ms;
    record.maxMs = Math.max(record.maxMs, ms);
    record.averageMs = record.calls === 1 ? ms : record.averageMs + (ms - record.averageMs) * 0.1;
  }

  // create an immutable execution descriptor from a system
  function createDescriptor(system) {
    return {
      id: system.id,
      phase: system.phase,
      order: system.order ?? 0,
      tick: system.tick,
      receiver: system,
    };
  }

  // register a system; deferred if called during a tick
  function register(system) {
    if (disposed) throw new Error("kernel is disposed");
    if (!system || typeof system !== "object") throw new TypeError("system must be an object");
    if (typeof system.id !== "string" || system.id === "") throw new TypeError("system.id must be a non-empty string");
    if (!PHASES.includes(system.phase)) throw new TypeError("system.phase must be a valid phase");
    if (typeof system.tick !== "function") throw new TypeError("system.tick must be a function");
    if (system.order !== undefined
      && (typeof system.order !== "number" || !Number.isFinite(system.order))) throw new TypeError("system.order must be a finite number");

    const descriptor = createDescriptor(system);

    if (ticking) {
      pending.push({ type: "register", descriptor });
      return;
    }

    systems.set(descriptor.id, descriptor);
    schedule = null;
  }

  // unregister a system; deferred if called during a tick
  function unregister(id) {
    if (ticking) {
      pending.push({ type: "unregister", id });
      return;
    }

    systems.delete(id);
    schedule = null;
  }

  // return systems for a phase, sorted by order
  function systemsForPhase(phase) {
    return [...systems.values()]
      .filter((s) => s.phase === phase)
      .sort((a, b) => a.order - b.order);
  }

  // report a system error without throwing
  function fail(error, systemId, phase, extra) {
    errors += 1;

    report.error(phase === "dispatch" ? "dispatch" : "system", error, { system: systemId, phase, ...extra });

    try {
      if (onError) onError({ error, systemId, phase });
    } catch (hookError) {
      report.error("hook", hookError, { hook: "onError" });
    }
  }

  // run one system tick, timed; a returned promise is reported, and so is its rejection
  function runSystem(system, phase, ctx, world, step) {
    const start = now();

    let failed = false;

    // run the tick; a returned promise is reported, never awaited
    try {
      const result = system.tick.call(system.receiver, ctx, world);
      if (result && typeof result.then === "function") {
        if (!warnedAsync.has(system.id)) {
          warnedAsync.add(system.id);
          report.error("async", new Error("system ticks are synchronous; " + system.id + " returned a promise"), { system: system.id, phase });
        }
        Promise.resolve(result).then(undefined, (error) => fail(error, system.id, phase, { async: true }));
      }
    } catch (error) {
      failed = true;

      if (error?.fatal) {
        pause();
        fail(error, system.id, phase, { fatal: true });
        dispatchFailure = { error, systemId: system.id, phase };
        throw error;
      }

      fail(error, system.id, phase);
    } finally {
      // time it, and keep the slowest system of the step
      const end = now();
      const ms = end - start;
      if (phaseSpan) phaseSpan.systems.push({ id: system.id, t0: start, t1: end, failed });
      if (!timings.has(system.id)) timings.set(system.id, { ...blankTiming(), phase });
      time(timings.get(system.id), ms, failed);
      if (step && ms > step.slowestMs) { step.slowestMs = ms; step.slowest = system.id; }
    }
  }

  // run all systems in a phase and time it
  function runPhase(phase, ctx, list, world) {
    const systems = list ?? systemsForPhase(phase);
    const start = now();
    const step = { slowest: null, slowestMs: 0 };

    // trace the phase when its frame is traced
    if (tracing) { phaseSpan = { phase, step: ctx?.stepIndex ?? 0, t0: start, t1: start, systems: [] }; tracing.phases.push(phaseSpan); }

    // run the systems in order, stopping on dispose
    phaseEdge(phase, "enter");

    try {
      for (const system of systems) {
        if (disposed) break;
        runSystem(system, phase, ctx, world, step);
      }
    } finally {
      phaseEdge(phase, "exit");

      const finished = now();
      const ms = finished - start;

      if (phaseSpan) { phaseSpan.t1 = finished; phaseSpan = null; }

      // time the phase, counted into update or render
      time(phaseTimes[phase], ms, false);

      if (phase === "update") updateTime += ms / 1000;
      else if (phase === "render") renderTime += ms / 1000;

      // an update over its budget is reported and handed to onOverrun
      if (phase === "update" && budgetMs !== null && ms > budgetMs) {
        overruns += 1;
        lastOverrun = { phase, ms, budget: budgetMs, system: step.slowest, systemMs: step.slowestMs };
        report.warning("overrun",
          "update step took " + ms.toFixed(2) + " ms of a " + budgetMs.toFixed(2) + " ms budget; slowest: " + (step.slowest ?? "none"), lastOverrun);

        if (onOverrun) {
          try {
            onOverrun({ phase, ms, budget: budgetMs, system: step.slowest, systemMs: step.slowestMs });
          } catch (error) {
            report.error("hook", error, { hook: "onOverrun" });
          }
        }
      }
    }
  }

  // execute all registered systems in fixed phase order -> { updateTime, renderTime }
  function dispatch(ctx, world = {}) {
    // never reentrant, never after dispose
    if (ticking) return { updateTime: null, renderTime: 0 };
    if (disposed) return { updateTime: null, renderTime: 0 };

    // start the dispatch: timings reset, the frame traced when asked
    ticking = true;
    dispatchFailure = null;
    if (traceFrames > 0) tracing = { frame: Number.isFinite(ctx?.frame) ? ctx.frame : dispatches, t0: now(), t1: 0, phases: [] };
    updateTime = 0;
    renderTime = 0;

    try {
      // the schedule, rebuilt after registrations change
      if (!schedule) {
        schedule = Object.fromEntries(PHASES.map((phase) => [phase, systemsForPhase(phase)]));
      }

      const currentSchedule = schedule;

      // every phase in order; update once per catch-up step
      for (const phase of PHASES) {
        if (disposed) break;
        if (phase === "update") {
          const steps = ctx?.catchUpSteps;
          if (!Number.isInteger(steps) || steps < 0) throw new Error("catchUpSteps must be a non-negative integer");

          for (let i = 0; i < steps; i += 1) {
            if (disposed) break;

            // per-step context with stepIndex for latch-aware systems
            const stepCtx = Object.freeze(Object.assign({}, ctx, { stepIndex: i }));
            runPhase("update", stepCtx, currentSchedule.update, world);
          }
        } else {
          runPhase(phase, ctx, currentSchedule[phase], world);
        }
      }
    } catch (error) {
      if (!dispatchFailure) {
        fail(error, null, "dispatch");
        pause();
      }
    } finally {
      // close the trace, keeping the last traceFrames
      if (tracing) {
        tracing.t1 = now();
        traced.push(tracing);
        while (traced.length > traceFrames) traced.shift();
        tracing = null;
      }

      ticking = false;
      dispatches += 1;

      // registrations queued during the dispatch apply now, or drop on dispose
      if (!disposed) {
        if (pending.length) {
          while (pending.length) {
            const op = pending.shift();
            if (op.type === "register") systems.set(op.descriptor.id, op.descriptor);
            else if (op.type === "unregister") systems.delete(op.id);
          }
          schedule = null;
        }
      } else {
        pending.length = 0;
        schedule = null;
      }
    }

    // update time only when a step ran
    return {
      updateTime: (ctx?.catchUpSteps > 0) ? updateTime : null,
      renderTime: renderTime,
    };
  }

  // detach from clock and release resources
  function dispose() {
    if (disposed) return;
    disposed = true;
    systems.clear();
    pending.length = 0;
    schedule = null;
  }

  const api = {                                         // public control surface
    register,                                           // add a system
    unregister,                                         // remove a system by id
    dispatch,                                           // run all phases, returns { updateTime, renderTime }
    trace(frames) {                                     // keep the last frames dispatches as spans; 0 stops and clears
      if (!Number.isInteger(frames) || frames < 0) throw new TypeError("trace takes a whole number of frames, 0 to stop");
      traceFrames = Math.min(frames, 3600);
      if (traceFrames === 0) traced.length = 0;
      while (traced.length > traceFrames) traced.shift();
    },
    timeline: () => JSON.parse(JSON.stringify(traced)), // the traced dispatches, oldest first -> frame[]
    dispose,                                            // detach and release
    stats: () => ({                                     // registration, dispatch, timing and failure counters
      systems: systems.size,
      pending: pending.length,
      dispatches,
      errors,
      overruns,
      lastOverrun,
      tracing: traceFrames,
      ticking,
      disposed,
      phases: Object.fromEntries(PHASES.map((p) => [p, { ...phaseTimes[p] }])),
      timings: Object.fromEntries([...timings].map(([id, t]) => [id, { ...t }])),
    }),
  };

  return finishApi(api, options.signal, undefined, report);

}

defineFactory(createKernel, {
  name:    "kernel",
  tier:    "control",
  summary: "registers systems and dispatches them through the fixed phases input, update, presentation, render",
  options: {
    onError: {
      kind: "hook",
      doc: "receives { error, systemId, phase } for every reported system error"
    },
    onOverrun: {
      kind: "hook",
      doc: "receives { phase, ms, budget } when an update step exceeds budgetMs"
    },
    onPhase: {
      kind: "hook",
      doc: "called with (phase, edge) around every phase run"
    },
    now: {
      kind: "hook",
      doc: "millisecond clock used only to time phases"
    },
    pause: {
      kind: "hook",
      doc: "called on a fatal system error"
    },
    budgetMs: {
      kind: "value",
      type: "number",
      doc: "per update step budget in ms, default 80% of stepTime"
    },
    stepTime: {
      kind: "value",
      type: "number",
      doc: "fixed step in seconds, used for the default budget"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the kernel when aborted"
    },
  },
  methods: [
    "register",
    "unregister",
    "dispatch",
    "trace",
    "timeline",
    "dispose",
    "stats",
    "onReport"
  ],
  values: [
    "disposed",
    "reports"
  ],
  reports: [
    "system",
    "async",
    "hook",
    "dispatch",
    "overrun"
  ]
});