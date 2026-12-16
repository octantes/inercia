// replay is the input/camera recording and playback service; records a timestamped state timeline
// owns frame storage, sampling, interpolation, looping, and bounds

// CONTRACT: createReplay(options) -> { startRecording, stopRecording, recordFrame, record, play, pause, stop, update,
//   seek, sample, clear, serialize, deserialize, duration, frames, dispose, stats }

// INVARIANTS
// a value structuredClone refuses is copied through JSON instead; the refusal is expected and stays silent
// frames are stored as { time, state } with nondecreasing time
// recordFrame clones the state so later mutation cannot corrupt the recording
// sample(time) is pure: it never advances playback and returns a clone
// default interpolation blends numbers, numeric arrays, and plain numeric objects; other values snap at t = 0.5
// interpolate(prev, next, t) is injectable and replaces the default blend
// maxFrames drops the oldest frames, so a long recording is bounded
// update(dt) advances the cursor by dt * speed and never moves it backwards
// looping wraps at the recorded duration; non-looping playback clamps and stops at the end
// deserialize validates and sorts frames and never leaves a malformed timeline loaded
// dt <= 0 is a no-op
// update(dt) advances by dt * speed and returns the sampled state, also to onFrame; dt <= 0 is a no-op
// serialize() is JSON-safe { version, fps, loop, speed, frames }; deserialize validates and sorts atomically, { ok, error }

// blend two values of the same shape without assuming a schema
import { defineFactory, finishApi } from "../../control/factory.js";

// blend two recorded values by t
function mix(a, b, t) {
  if (typeof a === "number" && typeof b === "number") return a + (b - a) * t;

  // typed arrays blend into the same typed array type
  if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b) && !(a instanceof DataView)) {
    const out = new a.constructor(Math.max(a.length, b.length));
    for (let i = 0; i < out.length; i++) out[i] = mix(a[i], b[i], t);
    return out;
  }

  if (Array.isArray(a) && Array.isArray(b)) {
    const length = Math.max(a.length, b.length);
    const out = new Array(length);
    for (let i = 0; i < length; i++) out[i] = mix(a[i], b[i], t);
    return out;
  }

  if (a && b && typeof a === "object" && typeof b === "object") {
    const out = {};
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) out[key] = mix(a[key], b[key], t);
    return out;
  }

  return t < 0.5 ? a : b;
}

// copy a value so recorded state is insulated from later mutation
function copy(value) {
  if (value === null || typeof value !== "object") return value;

  if (typeof structuredClone === "function") {
    try { return structuredClone(value); } catch {}
  }

  return JSON.parse(JSON.stringify(value));
}

// create the replay recorder and player
export function createReplay(options) {

  options ??= {};

  // recorded frames and how they play
  const frames = [];
  const fps = options.fps ?? 60;
  const frameDuration = options.frameDuration ?? (1 / fps);
  const maxFrames = options.maxFrames ?? Infinity;
  const interpolate = options.interpolate ?? mix;
  const clone = options.clone ?? copy;

  // transport
  let recording = false;
  let playing = false;
  let cursor = 0;
  let speed = options.speed ?? 1;
  let loop = options.loop ?? false;

  // return the recorded duration in seconds -> number
  function duration() {
    if (frames.length < 2) return 0;
    return frames[frames.length - 1].time - frames[0].time;
  }

  // find the last frame at or before a time
  function frameAt(time) {
    let lo = 0;
    let hi = frames.length - 1;

    if (time <= frames[0].time) return 0;
    if (time >= frames[hi].time) return hi;

    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (frames[mid].time <= time) lo = mid;
      else hi = mid;
    }

    return lo;
  }

  // begin a new recording, clearing prior frames by default -> { ok, error }
  function startRecording(startOptions = {}) {
    startOptions ??= {};

    const clear = startOptions.clear ?? true;

    if (clear) frames.length = 0;

    recording = true;
    playing = false;
    cursor = frames.length > 0 ? frames[0].time : 0;

    return { ok: true, error: null };
  }

  // stop capturing new frames
  function stopRecording() {
    recording = false;
  }

  // append one frame; time defaults to the next frame slot -> boolean
  function recordFrame(state, time) {
    if (!recording) return false;
    const last = frames.length > 0 ? frames[frames.length - 1].time : -frameDuration;
    const at = Number.isFinite(time) ? Math.max(time, last) : last + frameDuration;
    frames.push({ time: at, state: clone(state) });
    if (frames.length > maxFrames) frames.splice(0, frames.length - maxFrames);
    return true;
  }

  // begin playback, optionally from a time -> boolean
  function play(playOptions = {}) {
    playOptions ??= {};

    const from = playOptions.from;

    if (Number.isFinite(from)) cursor = from;
    else if (frames.length > 0) cursor = frames[0].time;
    if (typeof playOptions.loop === "boolean") loop = playOptions.loop;
    if (playOptions.speed !== undefined) setSpeed(playOptions.speed);

    playing = frames.length > 0;

    return playing;
  }

  // pause playback without dropping the cursor
  function pause() {
    playing = false;
  }

  // stop playback and rewind to the first frame
  function stop() {
    playing = false;
    cursor = frames.length > 0 ? frames[0].time : 0;
  }

  // set the playback speed
  function setSpeed(value) {
    if (Number.isFinite(value) && value >= 0) speed = value;
  }

  // sample the timeline at a time without advancing playback -> state | null
  function sample(time) {
    if (frames.length === 0) return null;

    const first = frames[0];
    const last = frames[frames.length - 1];

    if (time <= first.time) return clone(first.state);
    if (time >= last.time) return clone(last.state);

    const index = frameAt(time);
    const a = frames[index];
    const b = frames[index + 1];
    const span = b.time - a.time;
    const alpha = span > 0 ? (time - a.time) / span : 0;

    return clone(interpolate(a.state, b.state, alpha));
  }

  // move the cursor to a time and return the sampled state -> state | null
  function seek(time) {
    if (!Number.isFinite(time) || frames.length === 0) return null;
    cursor = time;
    return sample(cursor);
  }

  // advance playback by dt; onFrame receives the sampled state -> state | null
  function update(dt, onFrame) {
    if (!playing || frames.length === 0) return null;
    if (!(dt > 0)) return sample(cursor);

    const start = frames[0].time;
    const end = frames[frames.length - 1].time;

    cursor += dt * speed;

    if (cursor >= end) {
      if (loop && end > start) cursor = start + ((cursor - start) % (end - start));
      else {
        cursor = end;
        playing = false;
      }
    }

    const state = sample(cursor);

    if (typeof onFrame === "function") onFrame(state, cursor);

    return state;
  }

  // drop every recorded frame
  function clear() {
    frames.length = 0;
    cursor = 0;
    playing = false;
    recording = false;
  }

  // export a JSON-safe timeline -> { version, fps, loop, speed, frames }
  function serialize() {
    return {
      version: 1,
      fps,
      loop,
      speed,
      frames: frames.map((frame) => ({ time: frame.time, state: clone(frame.state) })),
    };
  }

  // load a serialized timeline, rejecting malformed input atomically -> { ok, error }
  function deserialize(payload) {
    const source = Array.isArray(payload) ? payload : payload?.frames;
    if (!Array.isArray(source)) return { ok: false, error: new Error("frames array is required") };

    // every frame checked and cloned before any replaces the recording
    const next = [];

    for (const frame of source) {
      if (!frame || typeof frame !== "object" || !Number.isFinite(frame.time)) {
        return { ok: false, error: new Error("frame time must be finite") };
      }
      next.push({ time: frame.time, state: clone(frame.state) });
    }

    // in time order, the new recording
    next.sort((a, b) => a.time - b.time);

    frames.length = 0;

    for (const frame of next) frames.push(frame);

    // loop and speed come with an object payload
    if (!Array.isArray(payload)) {
      if (typeof payload.loop === "boolean") loop = payload.loop;
      if (Number.isFinite(payload.speed) && payload.speed >= 0) speed = payload.speed;
    }

    // trimmed to maxFrames, the cursor back at the start
    if (frames.length > maxFrames) frames.splice(0, frames.length - maxFrames);

    cursor = frames.length > 0 ? frames[0].time : 0;

    return { ok: true, error: null };
  }

  // release all recorded frames
  function dispose() {
    clear();
  }

  // return a point-in-time view of the replay
  function stats() {
    return {
      frames: frames.length,
      recording,
      playing,
      cursor,
      duration: duration(),
      maxFrames,
      loop,
      speed,
    };
  }

  const api = {
    startRecording,      // begin capturing
    stopRecording,       // stop capturing
    recordFrame,         // append one { time, state } frame
    record: recordFrame, // alias for recordFrame
    play,                // begin playback
    pause,               // pause playback
    stop,                // stop playback and rewind
    setSpeed,            // set playback speed
    update,              // advance playback and sample
    seek,                // move cursor and sample
    sample,              // pure timeline sample
    clear,               // drop every frame
    serialize,           // export a JSON-safe timeline
    deserialize,         // load and validate a timeline
    duration,            // recorded length in seconds
    frames,              // raw frame array (read-only by convention)
    dispose,             // release frames
    stats,               // playback and recording summary
  };

  return finishApi(api, options.signal);

}

defineFactory(createReplay, {
  name:    "replay",
  tier:    "service",
  summary: "timestamped state recording with interpolated, seekable playback",
  options: {
    fps: {
      kind: "value",
      type: "number",
      doc: "default recording rate"
    },
    frameDuration: {
      kind: "value",
      type: "number",
      doc: "seconds per frame, overrides fps"
    },
    maxFrames: {
      kind: "value",
      type: "number",
      doc: "frames kept"
    },
    loop: {
      kind: "value",
      type: "boolean",
      doc: "wrap playback"
    },
    speed: {
      kind: "value",
      type: "number",
      doc: "playback rate"
    },
    interpolate: {
      kind: "hook",
      doc: "(prev, next, t) blend"
    },
    clone: {
      kind: "hook",
      doc: "copies recorded state"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "startRecording",
    "stopRecording",
    "recordFrame",
    "record",
    "play",
    "pause",
    "stop",
    "setSpeed",
    "update",
    "seek",
    "sample",
    "clear",
    "serialize",
    "deserialize",
    "duration",
    "dispose",
    "stats"
  ],
  values: [
    "frames",
    "disposed"
  ]
});