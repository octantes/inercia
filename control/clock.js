// clock is the time substrate; emits ticks with timing data, knows nothing outside of it
// owns scheduling, fixed timesteps, interpolation blend, and time metrics

// CONTRACT: createClock(options) -> { setOptions, getOptions, onReport, reports, onTick, recordPhase, now, fixedDt, start,
//   restart, stop, pause, resume, step, paused, stats }

// INVARIANTS
// accumulator >= 0 and < stepTime after a frame
// previousTime is null whenever the current timing interval has no baseline
// catchUpSteps <= maxCatchUp per frame
// blend in [0, 1)
// wallTime >= acceptedTime
// droppedTime only increases
// frameHandle is null when not scheduled
// stepTime > 0, maxFrameDelta > 0, maxCatchUp >= 1
// paused implies running; !running implies !paused
// frame increments exactly once per completed dispatch
// totalSteps increases by catchUpSteps each tick
// updateTime and renderTime are non-negative
// listeners has no duplicates
// onTick returns an unsubscribe function
// step() only runs when paused or stopped
// a disposed clock never starts again and takes no new listeners; step() still advances time for deterministic use
// start() resets timing metrics but retains lastError; resume() preserves them; stop() preserves them
// restart is exactly start
// timeScale (live, 0 to 8) scales real time before the accumulator: 2 runs twice as fast, 0 holds the simulation
// wallTime and acceptedTime stay real, so steps keep their fixed size
// every error is reported (frame, listener, time, hook) and kept as lastError; onError still receives it
// resume() drops fractional time when resetAccumulatorOnResume (default true), without counting it as droppedTime
// step() clears the accumulator before its one step
// ctx.frame is the zero-based index of the dispatch; stats().frame counts completed dispatches, manual steps included
// requestFrame schedules asynchronously, calls back once and returns a handle for cancelFrame
// frame timestamps and now() share one millisecond clock; every duration in stats() is in seconds

// TIME PHYSICS - tick()
// delta = real elapsed time since last frame (clamped to maxFrameDelta)
// accumulator = queue of real time not yet simulated, time owed to the simulation
// catchUpSteps = count of fixed simulation steps allocated this frame (clamped to maxCatchUp)
// update = phase that advances simulation by one fixed step
// totalSteps = total fixed simulation steps allocated since start()
// render = runs once per frame; on capped, discard excess steps and render current state
// blend = interpolation between previous and current fixed-step states (accumulator/stepTime)
// clock allocates fixed steps and emits a frame context
// consumer executes systems once per allocated step, then renders once

// TICK ORDER - each frame
// 1. measure delta time
// 2. add delta to accumulator
// 3. allocate up to maxCatchUp fixed steps
// 4. if still behind, discard excess and set capped
// 5. compute blend; consumer runs update catchUpSteps times, then renders once

import { defineFactory, finishApi, reporter } from "./factory.js";

const DEFAULT_STEP_TIME = 1 / 60;     // one simulation step per 16.67ms
const DEFAULT_MAX_FRAME_DELTA = 0.25; // clamp a single real frame
const DEFAULT_MAX_CATCH_UP = 5;       // catch up cap per frame

// returns the public control surface for the clock
export function createClock(options) {

  options ??= {};

  // timing knobs default to constants
  const stepTime = options.stepTime ?? options.fixedDt ?? DEFAULT_STEP_TIME;
  const maxFrameDelta = options.maxFrameDelta ?? options.maxFrameDt ?? DEFAULT_MAX_FRAME_DELTA;
  const maxCatchUp = options.maxCatchUp ?? options.maxUpdatesPerFrame ?? DEFAULT_MAX_CATCH_UP;

  // timing knobs validation
  if (!(stepTime > 0) || !Number.isFinite(stepTime)) throw new Error("stepTime must be finite and greater than 0");
  if (!Number.isFinite(maxFrameDelta) || maxFrameDelta <= 0) throw new Error("maxFrameDelta must be finite and greater than 0");
  let timeScale = options.timeScale ?? 1;  // how fast simulated time runs against real time
  if (!Number.isFinite(timeScale) || timeScale < 0) throw new Error("timeScale must be a finite number of 0 or more");
  if (!Number.isSafeInteger(maxCatchUp) || maxCatchUp < 1 || maxCatchUp > 1000) throw new Error("maxCatchUp must be a safe integer between 1 and 1000");

  // whether pausing drops accumulated debt
  const resetAccumulatorOnResume = options.resetAccumulatorOnResume ?? true;

  // injection points for testing - raf must schedule async, invoke cb once, and return handle compatible with cancelFrame
  const requestFrame = options.requestFrame ?? ((cb) => requestAnimationFrame(cb));
  const cancelFrame = options.cancelFrame ?? ((id) => cancelAnimationFrame(id));
  const now = options.now ?? (() => performance.now());

  const onError = options.onError;  // error reported - clock pauses instead of dying
  const report = reporter("clock");
  const signal = options.signal;    // optional AbortSignal for external cancellaton

  // injection point validations
  if (onError !== undefined && typeof onError !== "function") throw new TypeError("onError must be a function");
  if (typeof resetAccumulatorOnResume !== "boolean") throw new TypeError("resetAccumulatorOnResume must be a boolean");

  if (signal !== undefined) {
    if (typeof signal.aborted !== "boolean" || typeof signal.addEventListener !== "function" || typeof signal.removeEventListener !== "function") {
      throw new TypeError("signal must be an AbortSignal");
    }
  }

  for (const [name, fn] of Object.entries({ requestFrame, cancelFrame, now })) {
    if (typeof fn !== "function") throw new TypeError(name + " must be a function");
  }

  let abortHandler = null;   // handler to remove listener when signal aborts
  let stepping = false;      // reentrancy guard for manual step()
  let disposedClock = false; // a disposed clock never starts its frame loop or takes listeners again; step() still works

  const state = {         // all mutable timing data
    generation:  0,       // incremented on lifecycle changes to invalidate stale ticks
    running:     false,   // whether the clock is active
    paused:        false, // whether ticks are suspended
    previousTime:  null,  // ms timestamp of previous frame (null = unset)
    accumulator:   0,     // seconds of real time not yet simulated
    frameHandle:   null,  // handle returned by requestFrame (null = none)
    simulatedTime: 0,     // cumulative time represented by steps allocated by the clock
    frame:         0,     // completed tick dispatches, including manual steps
    totalSteps:    0,     // cumulative fixed steps allocated by the clock
    blend:         0,     // interpolation between previous and current fixed-step states
    acceptedTime:  0,     // accepted (clamped) seconds processed
    wallTime:      0,     // positive elapsed between active samples, before clamping
    droppedTime:   0,     // seconds discarded by the catch-up cap
    capped:        false, // whether the cap was hit this frame
    updateTime:    0,     // duration of the update phase this frame (s)
    renderTime:    0,     // duration of the render phase this frame (s)
    lastError:     null,  // last error encountered, retained across start()
  };

  const listeners = new Map(); // listener -> Set of registration tokens

  // report an error: store it and notify caller; never throw
  function reportError(error, code) {
    state.lastError = error;
    report.error(code, error, { fatal: !!error?.fatal });
    try { onError?.(error); } catch (hookError) { report.error("hook", hookError, { hook: "onError" }); }
  }

  // pause after an error, preserving generation safety
  function pauseAfterError(gen) {
    if (gen !== state.generation) return;
    if (state.running) state.paused = true;
    state.previousTime = null;
    cancelScheduledFrame();
  }

  // cancel a scheduled frame safely, nulling the handle first
  function cancelScheduledFrame() {
    const handle = state.frameHandle;

    state.frameHandle = null;

    if (handle !== null) {
      try {
        cancelFrame(handle);
      } catch (error) {
        reportError(error, "frame");
      }
    }
  }

  // notify all listeners with ctx, return false if a listener threw
  function notify(ctx, gen) {
    const snapshot = [...listeners].map(([listener, tokens]) => [listener, new Set(tokens)]);

    for (const [listener, tokens] of snapshot) {
      if (gen !== state.generation) return false;

      const current = listeners.get(listener);
      const stillActive = current && [...tokens].some((token) => current.has(token));
      if (!stillActive) continue;

      try {
        listener(ctx);
      } catch (error) {
        reportError(error, "listener");
        if (error?.fatal) {
          pauseAfterError(gen);
          return false;
        }
      }

      if (gen !== state.generation) return false;
    }

    return true;
  }

  // subscribe a tick listener; duplicate registrations share one subscription, each with its own unsubscribe -> () => void
  function onTick(listener) {
    if (typeof listener !== "function") throw new TypeError("listener must be a function");
    if (disposedClock) return () => {};

    let tokens = listeners.get(listener);

    if (!tokens) {
      tokens = new Set();
      listeners.set(listener, tokens);
    }

    const token = {};
    tokens.add(token);

    return () => {
      const current = listeners.get(listener);
      if (current) {
        current.delete(token);
        if (current.size === 0) listeners.delete(listener);
      }
    };
  }

  // schedule next frame carrying the current generation
  function schedule() {
    const gen = state.generation;
    try {
      const handle = requestFrame((timestamp) => tick(timestamp, gen));
      if (handle == null) throw new TypeError("requestFrame must return a non-null handle");
      state.frameHandle = handle;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      err.fatal = true;
      reportError(err, "frame");
      pauseAfterError(gen);
    }
  }

  // the heart of the clock: one call processes one frame
  function tick(timestamp, gen) {

    if (gen !== state.generation) return;
    state.frameHandle = null;
    if (!state.running || state.paused) return;

    let frameNow;

    try {
      frameNow = timestamp === undefined ? now() : timestamp;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      err.fatal = true;
      reportError(err, "time");
      pauseAfterError(gen);
      return;
    }

    // validations
    if (gen !== state.generation) return;

    if (!Number.isFinite(frameNow)) {
      const err = new Error("invalid timestamp");
      err.fatal = true;
      reportError(err, "time");
      pauseAfterError(gen);
      return;
    }

    // seed previousTime on first frame
    if (state.previousTime === null) state.previousTime = frameNow;

    // compute delta time in seconds
    let delta = (frameNow - state.previousTime) / 1000;

    // delta result validations
    if (!Number.isFinite(delta)) {
      const err = new Error("invalid time delta");
      err.fatal = true;
      reportError(err, "time");
      pauseAfterError(gen);
      return;
    }

    if (delta < 0) {
      delta = 0;
    } else {
      state.previousTime = frameNow;
      state.wallTime += delta;
    }

    // clamp delta time to maxFrameDelta
    if (delta > maxFrameDelta) delta = maxFrameDelta;

    // add clamped time to accumulator and acceptedTime
    state.accumulator += delta * timeScale;
    state.acceptedTime += delta;
    state.capped = false;

    // snap accumulator to stepTime within epsilon to prevent 60 Hz jitter
    if (stepTime - state.accumulator > 0 && stepTime - state.accumulator <= 1e-9) {
      state.accumulator = stepTime;
    }

    let catchUpSteps = 0;

    while (state.accumulator >= stepTime && catchUpSteps < maxCatchUp) {
      state.accumulator -= stepTime;
      state.simulatedTime += stepTime;
      state.totalSteps += 1;
      catchUpSteps += 1;
    }

    // discard excess with modulo and record droppedTime/capped
    if (state.accumulator >= stepTime) {
      const excess = state.accumulator - (state.accumulator % stepTime);
      state.droppedTime += excess;
      state.accumulator %= stepTime;
      if (state.accumulator >= stepTime) state.accumulator = 0;
      state.capped = true;
    }

    // compute blend
    state.blend = state.accumulator / stepTime;

    // bail if paused/stopped was triggered during catchUpSteps
    if (!state.running || state.paused) {
      state.frameHandle = null;
      return;
    }

    const ctx = {                         // transient per tick snapshot
      stepTime,                           // seconds per simulated step
      catchUpSteps,                       // fixed steps allocated this frame
      blend: state.blend,                 // interpolation factor [0,1)
      simulatedTime: state.simulatedTime, // cumulative time allocated by the clock
      frame: state.frame,                 // zero-based index of this dispatch
      totalSteps: state.totalSteps,       // total fixed steps allocated by the clock
      acceptedTime: state.acceptedTime,   // accepted (clamped) seconds
      wallTime: state.wallTime,           // positive elapsed between active samples, before clamping
      accumulator: state.accumulator,     // unsimulated seconds remaining
      droppedTime: state.droppedTime,     // seconds discarded by cap
      capped: state.capped,               // whether cap was hit this frame
      paused: state.paused,               // whether clock is paused
      running: state.running,             // whether clock is active
    };

    // reset phase timings before dispatch
    state.updateTime = 0;
    state.renderTime = 0;

    // call every listener synchronously with ctx
    if (!notify(Object.freeze(ctx), gen)) return;

    if (gen !== state.generation) return;

    // bail if paused/stopped during listeners
    if (!state.running || state.paused) {
      state.frameHandle = null;
      return;
    }

    // increment frame and schedule the next tick
    state.frame += 1;

    if (gen === state.generation) {
      schedule();
    }

  }

  // reset all metrics and schedule first tick
  function start() {
    if (disposedClock || state.running) return;
    if (signal && signal.aborted) return;

    // a new generation, every counter from zero
    state.generation += 1;
    state.running = true;
    state.paused = false;
    state.previousTime = null;
    state.accumulator = 0;
    state.simulatedTime = 0;
    state.frame = 0;
    state.totalSteps = 0;
    state.blend = 0;
    state.acceptedTime = 0;
    state.wallTime = 0;
    state.droppedTime = 0;
    state.capped = false;
    state.updateTime = 0;
    state.renderTime = 0;

    // an abort signal stops it
    if (signal && !abortHandler) {
      abortHandler = () => stop();
      signal.addEventListener("abort", abortHandler, { once: true });
    }

    // the first frame
    schedule();
  }

  // halt and cancel with metrics preserved
  function stop() {
    state.running = false;
    state.paused = false;
    state.generation += 1;
    state.previousTime = null;

    if (abortHandler && signal) {
      signal.removeEventListener("abort", abortHandler);
      abortHandler = null;
    }

    cancelScheduledFrame();
  }

  // cancel scheduling, no ticks run
  function pause() {
    if (!state.running || state.paused) return;
    state.paused = true;
    state.generation += 1;
    state.previousTime = null;
    cancelScheduledFrame();
  }

  // optionally reset accumulator, schedule a fresh tick
  function resume() {
    if (!state.running || !state.paused) return;

    state.paused = false;
    state.generation += 1;

    if (resetAccumulatorOnResume) {
      state.accumulator = 0;
      state.blend = 0;
    }

    state.previousTime = null;

    schedule();
  }

  // stop, clear and start
  function restart() {
    stop();
    start();
  }

  // dispatch 
  function step() {
    if (stepping || (state.running && !state.paused)) return;

    stepping = true;

    try {
      const gen = state.generation;

      // advance by exactly one fixed step, with no wall time behind it
      state.previousTime = null;
      state.accumulator = 0;
      state.simulatedTime += stepTime;
      state.totalSteps += 1;
      state.blend = 0;
      state.capped = false;

      // the context a frame would carry, for one step and no blend
      const ctx = {                         // transient per tick snapshot
        stepTime,                           // seconds per simulated step
        catchUpSteps: 1,                    // one step for scrubbing
        blend: 0,                           // no interpolation in a single step
        simulatedTime: state.simulatedTime, // cumulative time allocated by the clock
        frame: state.frame,                 // zero-based index of this dispatch
        totalSteps: state.totalSteps,       // total fixed steps allocated by the clock
        acceptedTime: state.acceptedTime,   // accepted (clamped) seconds
        wallTime: state.wallTime,           // positive elapsed between active samples, before clamping
        accumulator: state.accumulator,     // unsimulated seconds remaining
        droppedTime: state.droppedTime,     // seconds discarded by cap
        capped: state.capped,               // whether cap was hit this frame
        paused: state.paused,               // whether clock is paused
        running: state.running,             // whether clock is active
      };

      // reset phase timings before dispatch
      state.updateTime = 0;
      state.renderTime = 0;

      // dispatch; a newer generation ends the step here
      if (!notify(Object.freeze(ctx), gen)) return;
      if (gen !== state.generation) return;

      state.frame += 1;
    } finally {
      stepping = false;
    }
  }

  // store per-phase timing for stats()
  function recordPhase(phase, seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return;
    if (phase === "update") state.updateTime += seconds;
    else if (phase === "render") state.renderTime += seconds;
  }

  // return a centralized read of all timing metrics
  function stats() {
    return {
      simulatedTime: state.simulatedTime, // cumulative time allocated by the clock
      frame: state.frame,                 // completed tick dispatches, including manual steps
      totalSteps: state.totalSteps,       // total fixed steps allocated by the clock
      blend: state.blend,                 // interpolation factor [0,1)
      acceptedTime: state.acceptedTime,   // accepted (clamped) seconds
      wallTime: state.wallTime,           // positive elapsed between active samples, before clamping
      paused: state.paused,               // whether clock is paused
      running: state.running,             // whether clock is active
      accumulator: state.accumulator,     // unsimulated seconds remaining
      droppedTime: state.droppedTime,     // seconds discarded by cap
      capped: state.capped,               // whether cap was hit this frame
      updateTime: state.updateTime,       // duration of update phase (s)
      renderTime: state.renderTime,       // duration of render phase (s)
      lastError: state.lastError,         // last error encountered, or null
    }
  }

  // stop and drop every tick listener
  function dispose() {
    disposedClock = true;
    stop();
    listeners.clear();
  }

  // the live option: how fast simulated time runs -> { timeScale }
  function getOptions() {
    return { timeScale };
  }

  // change how fast simulated time runs while running; a bad value is reported as option; returns the keys taken -> string[]
  function setOptions(partial) {
    const v = partial?.timeScale;
    if (v === undefined) return [];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0
      || v > 8) { report.warning("option", "timeScale ignored: not a number from 0 to 8", { key: "timeScale" }); return []; }
    timeScale = v;
    return ["timeScale"];
  }

  const api = {                            // public control surface
    setOptions,                            // change how fast simulated time runs
    getOptions,                            // read how fast simulated time runs
    onTick,                                // register a tick listener
    recordPhase,                           // store per-phase timing
    now,                                   // current time function -> number
    stepTime,                              // seconds per simulated step
    fixedDt: stepTime,                     // alias for compatibility
    start,                                 // reset and start
    restart,                               // reset and restart
    stop,                                  // halt and preserve metrics
    pause,                                 // suspend ticks
    resume,                                // resume after pause
    step,                                  // advance one step without scheduling
    get paused() { return state.paused; }, // paused flag
    stats,                                 // centralized metrics snapshot
    dispose,                               // stop and drop listeners
  };

  return finishApi(api, options.signal, undefined, report);

}

defineFactory(createClock, {
  name:    "clock",
  tier:    "control",
  summary: "the time substrate; fixed steps, catch-up, interpolation blend and timing metrics",
  options: {
    timeScale: {
      kind: "value",
      live: true,
      type: "number",
      min: 0,
      max: 8,
      step: 0.05,
      unit: "x",
      group: "time",
      default: 1,
      doc: "how fast simulated time runs against real time"
    },
    stepTime: {
      kind: "value",
      type: "number",
      doc: "seconds per fixed step",
      default: 0.016666666666666666
    },
    fixedDt: {
      kind: "value",
      type: "number",
      doc: "alias of stepTime"
    },
    maxFrameDelta: {
      kind: "value",
      type: "number",
      doc: "largest wall delta accepted per frame, seconds"
    },
    maxFrameDt: {
      kind: "value",
      type: "number",
      doc: "alias of maxFrameDelta"
    },
    maxCatchUp: {
      kind: "value",
      type: "number",
      doc: "most fixed steps per frame"
    },
    maxUpdatesPerFrame: {
      kind: "value",
      type: "number",
      doc: "alias of maxCatchUp"
    },
    resetAccumulatorOnResume: {
      kind: "value",
      type: "boolean",
      doc: "drop fractional time on resume",
      default: true
    },
    requestFrame: {
      kind: "hook",
      doc: "schedules the next frame, default requestAnimationFrame"
    },
    cancelFrame: {
      kind: "hook",
      doc: "cancels a scheduled frame"
    },
    now: {
      kind: "hook",
      doc: "millisecond clock in the same domain as frame timestamps"
    },
    onError: {
      kind: "hook",
      doc: "receives clock-internal errors"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "stops and disposes the clock when aborted"
    }
  },
  methods: [
    "setOptions",
    "getOptions",
    "onReport",
    "onTick",
    "recordPhase",
    "now",
    "start",
    "restart",
    "stop",
    "pause",
    "resume",
    "step",
    "stats",
    "dispose"
  ],
  values: [
    "reports",
    "stepTime",
    "fixedDt",
    "paused",
    "disposed"
  ],
  reports: [
    "frame",
    "listener",
    "time",
    "hook",
    "option"
  ]
});