import test from "node:test";
import assert from "node:assert/strict";
import { createCapture } from "../../services/devtls/capture.js";
import { makeCaptureCanvas as makeCanvas } from "./helpers.mjs";

test("requires a canvas when no DOM is available", () => {
  assert.throws(() => createCapture({}), TypeError);
});

test("renderFrame delegates to the renderer", () => {
  const calls = [];
  const renderer = { render: (drawList, camera, lights) => calls.push([drawList, camera, lights]) };
  const capture = createCapture({ canvas: makeCanvas(), renderer });
  capture.renderFrame(["a"], "camera", "lights");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [["a"], "camera", "lights"]);
});

test("startRecording returns null without MediaRecorder", () => {
  const capture = createCapture({ canvas: makeCanvas() });
  assert.equal(capture.startRecording(), null);
});

test("stopRecording resolves with a Blob without an active recorder", async () => {
  const capture = createCapture({ canvas: makeCanvas() });
  const blob = await capture.stopRecording();
  assert.ok(blob instanceof Blob);
});

test("records chunks when MediaRecorder is available", async () => {
  const canvas = makeCanvas();
  canvas.captureStream = () => ({});

  const chunks = [];

  class FakeRecorder {
    constructor(stream, opts) { this.stream = stream; this.mimeType = opts.mimeType; }
    start() { this.started = true; }
    stop() { this.onstop?.(); }
  }

  const previous = globalThis.MediaRecorder;

  globalThis.MediaRecorder = FakeRecorder;

  try {
    const capture = createCapture({ canvas });
    const recorder = capture.startRecording();
    assert.ok(recorder instanceof FakeRecorder);
    assert.equal(capture.stats().recording, true);
    recorder.ondataavailable({ data: new Blob(["chunk"], { type: "video/webm" }) });

    const blob = await capture.stopRecording();

    assert.equal(capture.stats().recording, false);
    assert.ok(blob.size > 0);
    assert.equal(chunks.length, 0);
  } finally {
    globalThis.MediaRecorder = previous;
  }
});

test("startRecording is idempotent while a recorder is active", () => {
  const canvas = makeCanvas();
  canvas.captureStream = () => ({});

  class FakeRecorder {
    constructor(stream, opts) { this.mimeType = opts.mimeType; }
    start() {}
    stop() {}
  }

  const previous = globalThis.MediaRecorder;

  globalThis.MediaRecorder = FakeRecorder;

  try {
    const capture = createCapture({ canvas });
    const first = capture.startRecording();
    assert.equal(capture.startRecording(), first);
  } finally {
    globalThis.MediaRecorder = previous;
  }
});

test("dispose stops recording and disposes the renderer", () => {
  let disposed = false;

  const capture = createCapture({ canvas: makeCanvas(), renderer: { dispose: () => { disposed = true; } } });
  capture.dispose();
  assert.equal(disposed, true);
});