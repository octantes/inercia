// capture is the offscreen render + recording service; renders from any camera to an offscreen canvas
// owns an offscreen canvas, renderer, and optional MediaRecorder

// CONTRACT: createCapture(options) -> { canvas, renderer, renderFrame, startRecording, stopRecording, dispose, stats }

// INVARIANTS
// stopping a recorder that already stopped throws; at dispose that is expected cleanup and stays silent
// requires a canvas: options.canvas, OffscreenCanvas, or document.createElement
// renderFrame delegates to the supplied renderer and returns stats
// startRecording returns null when MediaRecorder or captureStream is unavailable
// stopRecording always resolves with a Blob, even when no recorder is active
// dispose stops recording and disposes the renderer
// stats reports recording state and chunk count

import { defineFactory, finishApi } from "../../control/factory.js";

// create the offscreen capture service
export function createCapture(options) {

  options ??= {};

  const width = options.width ?? 640;
  const height = options.height ?? 480;
  const backend = options.backend ?? "webgl2";

  let canvas = options.canvas ?? null;

  if (!canvas) {
    if (typeof OffscreenCanvas !== "undefined") {
      canvas = new OffscreenCanvas(width, height);
    } else if (typeof document !== "undefined") {
      canvas = document.createElement("canvas");
      canvas.width = width; canvas.height = height;
    } else {
      throw new TypeError("canvas unavailable");
    }
  }

  // renderer created by caller? We accept a renderer factory via options to avoid import cycle
  const renderer = options.renderer ?? null;

  let recorder = null;
  let chunks = [];

  // render one frame through the supplied renderer -> stats
  function renderFrame(drawList, camera, lights) {
    if (renderer) renderer.render(drawList, camera, lights);
    return stats();
  }

  // start a MediaRecorder over the canvas stream -> MediaRecorder | null
  function startRecording(mimeType = "video/webm", options = {}) {
    options ??= {};

    if (recorder) return recorder;
    if (typeof MediaRecorder === "undefined" || !canvas.captureStream) return null;

    const fps = options.fps ?? 30;
    const stream = canvas.captureStream(fps);
    const next = new MediaRecorder(stream, { mimeType });

    chunks = [];
    next.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };

    // a recorder that fails to start is never kept, so the next call can try again
    next.start();
    recorder = next;
    return recorder;
  }

  // stop recording and resolve with the captured Blob -> Promise<Blob>
  function stopRecording() {
    return new Promise((resolve) => {
      const active = recorder;
      if (!active) { resolve(new Blob(chunks, { type: "video/webm" })); return; }

      const type = active.mimeType || "video/webm";

      active.onstop = () => {
        const blob = new Blob(chunks, { type });
        resolve(blob);
      };
      recorder = null;

      // a recorder that already went inactive never fires onstop again
      if (active.state === "inactive") { resolve(new Blob(chunks, { type })); return; }
      try { active.stop(); } catch { resolve(new Blob(chunks, { type })); }
    });
  }

  // stop recording and dispose the renderer
  function dispose() {
    if (recorder) { try { recorder.stop(); } catch {} recorder = null; }
    if (renderer && typeof renderer.dispose === "function") renderer.dispose();
  }

  // return recording state and chunk count
  function stats() {
    return { recording: !!recorder, chunks: chunks.length };
  }

  const api = { canvas, renderer, renderFrame, startRecording, stopRecording, dispose, stats };
  return finishApi(api, options.signal);

}

defineFactory(createCapture, {
  name:    "capture",
  tier:    "service",
  summary: "renders through a renderer to an offscreen canvas and records it to a blob",
  options: {
    canvas: {
      kind: "value",
      type: "Canvas",
      doc: "target canvas, default an OffscreenCanvas"
    },
    width: {
      kind: "value",
      type: "number",
      doc: "canvas width when created"
    },
    height: {
      kind: "value",
      type: "number",
      doc: "canvas height when created"
    },
    renderer: {
      kind: "capability",
      of: "render",
      doc: "renderer drawing into the canvas"
    },
    backend: {
      kind: "value",
      type: "string",
      doc: "backend name for a created renderer"
    },
    signal: {
      kind: "value",
      type: "AbortSignal",
      doc: "disposes the instance when aborted"
    }
  },
  methods: [
    "renderFrame",
    "startRecording",
    "stopRecording",
    "dispose",
    "stats"
  ],
  values: [
    "canvas",
    "renderer",
    "disposed"
  ]
});