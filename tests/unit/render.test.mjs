import test from "node:test";
import assert from "node:assert/strict";
import { createRenderer } from "../../services/render/render.js";
import { createRendererFor } from "../../services/render/startup.js";
import { makeWebGLCanvas as makeCanvas } from "./helpers.mjs";

test("renderer returns expected shape", () => {
  const canvas = makeCanvas();
  const r = createRenderer({ canvas, backend: "2d" });
  assert.equal(typeof r.resize, "function");
  assert.equal(typeof r.clear, "function");
  assert.equal(typeof r.render, "function");
  assert.equal(typeof r.createMesh, "function");
  assert.equal(typeof r.dispose, "function");
  assert.equal(typeof r.stats, "function");
  assert.equal(r.backend, "2d");
});

test("renderer resize updates dimensions", () => {
  const canvas = makeCanvas();
  const r = createRenderer({ canvas, backend: "2d" });
  r.resize(320, 240);
  assert.equal(canvas.width, 320);
  assert.equal(canvas.height, 240);
});

test("renderer render draws list", () => {
  const canvas = makeCanvas();
  const r = createRenderer({ canvas, backend: "webgl2" });
  const mesh = r.createMesh({ positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]) });
  const result = r.render([{ mesh, modelMatrix: null, color: [1, 0, 0, 1] }], null);
  assert.equal(result.drawCalls, 1);
  assert.equal(result.triangles, 1);
});

test("renderer dispose is idempotent", () => {
  const canvas = makeCanvas();
  const r = createRenderer({ canvas, backend: "2d" });
  r.dispose();
  r.dispose();
  assert.equal(r.stats().disposed, true);
});

test("renderer invalid backend throws", () => {
  const canvas = makeCanvas();
  assert.throws(() => createRenderer({ canvas, backend: "webgl" }), Error);
});

test("renderer webgl2 backend", () => {
  const canvas = makeCanvas();
  const gl = canvas.getContext("webgl2");

  let viewportCalled = false;
  gl.viewport = () => { viewportCalled = true; };

  const r = createRenderer({ canvas, backend: "webgl2" });
  assert.equal(r.backend, "webgl2");
  r.resize(100, 50);
  assert.equal(viewportCalled, true);

  let resizeCalled = false;

  const r2 = createRenderer({ canvas, backend: "webgl2", onResize: (w, h) => { resizeCalled = true; } });
  r2.resize(10, 10);
  assert.equal(resizeCalled, true);
});

test("renderer DPR scaling", () => {
  const canvas = makeCanvas();
  const r = createRenderer({ canvas, backend: "2d", dpr: 2 });
  r.resize(100, 50);
  assert.equal(canvas.width, 200);
  assert.equal(canvas.height, 100);
});

test("renderer disposed throws", () => {
  const canvas = makeCanvas();
  const r = createRenderer({ canvas, backend: "2d" });
  r.dispose();
  assert.throws(() => r.resize(10, 10), Error);
  assert.throws(() => r.clear(), Error);
  assert.throws(() => r.render([], null), Error);
});

test("createMesh validates input", () => {
  const canvas = makeCanvas();
  const r = createRenderer({ canvas, backend: "webgl2" });
  assert.throws(() => r.createMesh({ positions: new Float32Array([]) }), Error);
  assert.throws(() => r.createMesh({ positions: new Float32Array([1, 2]) }), Error);

  const mesh = r.createMesh({ positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]) });
  assert.ok(mesh.count > 0);
  mesh.dispose();
});

test("indexed mesh invokes drawElements", () => {
  const canvas = makeCanvas();
  const r = createRenderer({ canvas, backend: "webgl2" });
  const mesh = r.createMesh({ positions: new Float32Array([0,0,0,1,0,0,0,1,0]), indices: new Uint16Array([0,1,2]) });
  assert.equal(mesh.indexed, true);

  const result = r.render([{ mesh, modelMatrix: null, color: [1,0,0,1] }], null);
  assert.equal(result.drawCalls, 1);
  assert.equal(result.triangles, 1);
});

test("normals and uvs length mismatch", () => {
  const canvas = makeCanvas();
  const r = createRenderer({ canvas, backend: "webgl2" });
  assert.throws(() => r.createMesh({ positions: new Float32Array([0,0,0,1,0,0,0,1,0]), normals: new Float32Array([0,0,0]) }), Error);
  assert.throws(() => r.createMesh({ positions: new Float32Array([0,0,0,1,0,0,0,1,0]), uvs: new Float32Array([0,0]) }), Error);
});

test("createTexture validates input", () => {
  const canvas = makeCanvas();
  const r = createRenderer({ canvas, backend: "webgl2" });
  assert.throws(() => r.createTexture({ width: 0, height: 1 }), Error);
  assert.throws(() => r.createTexture({ data: new Uint8Array(3), width: 1, height: 1 }), Error);

  const t = r.createTexture({ width: 2, height: 2 });
  assert.equal(t.width, 2);
  assert.equal(t.height, 2);
  t.dispose();
});

test("createTexture from image-like", () => {
  const canvas = makeCanvas();
  const r = createRenderer({ canvas, backend: "webgl2" });
  const img = { width: 2, height: 2 };
  const t = r.createTexture({ data: img });
  assert.equal(t.width, 2);
  assert.equal(t.height, 2);
  t.dispose();
});

test("createTexture from raw data", () => {
  const canvas = makeCanvas();
  const r = createRenderer({ canvas, backend: "webgl2" });
  const t = r.createTexture({ data: new Uint8Array([255,0,0,255]), width: 1, height: 1 });
  assert.equal(t.width, 1);

  const mesh = r.createMesh({ positions: new Float32Array([0,0,0,1,0,0,0,1,0]) });
  const result = r.render([{ mesh, modelMatrix: null, color: [1,1,1,1], texture: t }], null);
  assert.equal(result.drawCalls, 1);
  t.dispose();
  assert.throws(() => r.render([{ mesh, modelMatrix: null, color: [1,1,1,1], texture: t }], null), Error);
});

test("createTexture guards disposed", () => {
  const canvas = makeCanvas();
  const r = createRenderer({ canvas, backend: "webgl2" });
  r.dispose();
  assert.throws(() => r.createTexture({ width: 1, height: 1 }), Error);
});

test("backend parity createTexture", () => {
  for (const backend of ["2d", "webgpu"]) {
    const canvas = makeCanvas();
    const r = createRenderer({ canvas, backend });
    const t = r.createTexture({ width: 1, height: 1 });
    assert.ok(t.id >= 0);
    t.dispose();
  }
});

test("webgpu backend parity createMesh", () => {
  const canvas = makeCanvas();
  const r = createRenderer({ canvas, backend: "webgpu" });
  const mesh = r.createMesh({ positions: new Float32Array([0,0,0,1,0,0,0,1,0]), indices: new Uint16Array([0,1,2]) });
  assert.equal(mesh.indexed, true);
  assert.equal(mesh.count, 3);
  mesh.dispose();
});

test("draw modes validate on webgl2", () => {
  const canvas = makeCanvas();
  const r = createRenderer({ canvas, backend: "webgl2" });
  const mesh = r.createMesh({ positions: new Float32Array([0,0,0,1,0,0,0,1,0]) });

  for (const mode of ["lit", "unlit", "wireframe", "skybox"]) {
    const res = r.render([{ mesh, mode }], null);
    assert.equal(res.drawCalls, 1);
  }

  assert.throws(() => r.render([{ mesh, mode: "invalid" }], null), Error);
  assert.throws(() => r.render([{ mesh, mode: "" }], null), Error);
  r.dispose();
});

test("draw modes validate on webgpu", async () => {
  const { device, canvas: gpuCanvas } = makeWebGPUMock();
  const r = createRenderer({ canvas: gpuCanvas, backend: "webgpu", device });

  await new Promise((resolve) => setTimeout(resolve, 20));

  const mesh = r.createMesh({ positions: new Float32Array([0,0,0,1,0,0,0,1,0]) });

  for (const mode of ["lit", "unlit", "wireframe", "skybox"]) {
    const res = r.render([{ mesh, mode }], null);
    assert.equal(res.drawCalls, 1);
  }

  assert.throws(() => r.render([{ mesh, mode: "invalid" }], null), Error);
  r.dispose();
});

function makeWebGPUMock() {
  const device = {
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createSampler: () => ({}),
    createBuffer: (desc) => ({ destroy: () => {}, size: desc.size }),
    createTexture: (desc) => ({ createView: () => ({}), destroy: () => {} }),
    createRenderPipeline: () => ({}),
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      beginRenderPass: () => ({
        setPipeline: () => {},
        setVertexBuffer: () => {},
        setIndexBuffer: () => {},
        setBindGroup: () => {},
        draw: () => {},
        drawIndexed: () => {},
        end: () => {},
      }),
      finish: () => ({}),
    }),
    queue: {
      writeBuffer: () => {},
      writeTexture: () => {},
      copyExternalImageToTexture: () => {},
      submit: () => {},
    },
  };
  const context = {
    configure: () => {},
    getCurrentTexture: () => ({ createView: () => ({}) }),
  };
  const canvas = makeCanvas();
  canvas.getContext = (type) => (type === "webgpu" ? context : null);
  canvas.width = 4;
  canvas.height = 4;

  return { device, context, canvas };
}

test("webgpu backend render with mock device", async () => {
  const { device, canvas } = makeWebGPUMock();
  const r = createRenderer({ canvas, backend: "webgpu", device });

  // wait for async init
  await new Promise((resolve) => setTimeout(resolve, 20));

  const mesh = r.createMesh({ positions: new Float32Array([0,0,0,1,0,0,0,1,0]) });
  const tex = r.createTexture({ data: new Uint8Array([255,0,0,255]), width: 1, height: 1 });
  const result = r.render([{ mesh, modelMatrix: null, color: [1,1,1,1], texture: tex }], null);
  assert.equal(result.drawCalls, 1);
  assert.equal(result.triangles, 1);
  r.dispose();
});

test("stats reports drawCalls and triangles", () => {
  const canvas = makeCanvas();
  const r = createRenderer({ canvas, backend: "webgl2" });
  const mesh = r.createMesh({ positions: new Float32Array([0,0,0,1,0,0,0,1,0]) });
  r.render([{ mesh, modelMatrix: null, color: [1,0,0,1] }], null);

  const stats = r.stats();
  assert.equal(stats.drawCalls, 1);
  assert.equal(stats.triangles, 1);
});

test("dispose deletes tracked meshes", () => {
  const canvas = makeCanvas();
  const r = createRenderer({ canvas, backend: "webgl2" });
  const mesh = r.createMesh({ positions: new Float32Array([0,0,0,1,0,0,0,1,0]) });
  r.dispose();
  assert.throws(() => r.render([{ mesh, modelMatrix: null, color: [1,0,0,1] }], null), Error);
});

test("ResizeObserver DPR scaling honors fixed dpr", () => {
  const savedWindow = globalThis.window;
  const savedRO = globalThis.ResizeObserver;
  const canvas = makeCanvas();

  let observerCb = null;

  globalThis.window = { innerWidth: 100, innerHeight: 50 };
  globalThis.ResizeObserver = class {
    constructor(cb) { observerCb = cb; }
    observe() {}
    disconnect() {}
  };

  const r = createRenderer({ canvas, backend: "2d", dpr: 1 });

  // simulate device-pixel-content-box report on a 2x display
  observerCb([{ devicePixelContentBoxSize: [{ inlineSize: 200, blockSize: 100 }], contentRect: { width: 100, height: 50 } }]);

  // fixed dpr:1 must not double-scale; canvas stays 100x50
  assert.equal(canvas.width, 100);
  assert.equal(canvas.height, 50);
  globalThis.window = savedWindow;
  globalThis.ResizeObserver = savedRO;
});
test("renderer exposes lifecycle surface", () => {
  const canvas = makeCanvas();
  const r = createRenderer({ canvas, backend: "2d" });
  assert.equal(typeof r.textureReady, "function");
  assert.equal(typeof r.isLost, "function");
  assert.equal(typeof r.onLost, "function");
  assert.equal(typeof r.abandon, "function");
  assert.equal(r.isLost(), false);
  assert.ok(r.lost instanceof Promise);
  r.dispose();
});

test("webgl2 context loss resolves lost and blocks draws", async () => {
  const canvas = makeCanvas();
  const listeners = {};
  canvas.addEventListener = (type, fn) => { listeners[type] = fn; };
  canvas.removeEventListener = (type) => { delete listeners[type]; };

  const r = createRenderer({ canvas, backend: "webgl2" });

  let notified = 0;
  r.onLost(() => notified++);
  assert.equal(r.isLost(), false);
  listeners["webglcontextlost"]({ preventDefault: () => {} });
  assert.equal(r.isLost(), true);
  assert.equal(notified, 1);

  const detail = await r.lost;
  assert.match(detail.reason.message, /context lost/);
  assert.deepEqual(r.render([], null), { drawCalls: 0, triangles: 0 });
  r.dispose();
});

test("textureReady reflects handle state", () => {
  const canvas = makeCanvas();
  const r = createRenderer({ canvas, backend: "webgl2" });
  assert.equal(r.textureReady(null), true);

  const t = r.createTexture({ width: 1, height: 1 });
  assert.equal(r.textureReady(t), true);
  t.dispose();
  assert.equal(r.textureReady(t), false);
  r.dispose();
});

test("abandon is idempotent and prevents reuse", () => {
  const canvas = makeCanvas();
  const r = createRenderer({ canvas, backend: "2d" });
  r.abandon();
  r.abandon();
  assert.equal(r.isLost(), true);
  assert.equal(r.stats().abandoned, true);
  assert.throws(() => r.render([], null), Error);
});

test("createRendererFor boots a working backend", async () => {
  const canvas = makeCanvas();
  const boot = await createRendererFor({ canvas, preferred: "2d" });
  assert.equal(boot.backend, "2d");
  assert.equal(boot.fallback, false);
  assert.ok(boot.renderer);
  assert.equal(boot.canvas, canvas);
  boot.renderer.dispose();
});

test("createRendererFor falls back when preferred fails", async () => {
  const boot = await createRendererFor({
    preferred: "webgpu",
    canvas: makeCanvas(),
    createCanvas: () => makeCanvas(),
  });
  assert.equal(boot.backend, "webgl2");
  assert.equal(boot.fallback, true);
  boot.renderer.dispose();
});

test("a webgpu boot with no adapter leaves the page canvas clean for the fallback", async () => {
  const page = makeCanvas();

  let fresh = 0;

  const boot = await createRendererFor({ preferred: "webgpu", canvas: page, createCanvas: () => { fresh += 1; return makeCanvas(); } });
  assert.equal(boot.backend, "webgl2");
  assert.equal(boot.canvas, page, "no gpu, no adapter: the same canvas draws");
  assert.equal(fresh, 0);
  boot.renderer.dispose();
});

test("a software webgpu adapter fails over unless allowed, and a claimed canvas is replaced in place", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const adapter = { info: { isFallbackAdapter: true }, requestDevice: async () => { throw new Error("device"); } };
  Object.defineProperty(globalThis, "navigator",
    { value: { gpu: { requestAdapter: async () => adapter, getPreferredCanvasFormat: () => "bgra8unorm" } }, configurable: true });

  try {
    const page = makeCanvas();
    const boot = await createRendererFor({ preferred: "webgpu", canvas: page, createCanvas: () => makeCanvas() });
    assert.equal(boot.backend, "webgl2");
    assert.equal(boot.canvas, page, "a refused software adapter never touched the canvas");
    boot.renderer.dispose();

    const allowed = await createRendererFor({ preferred: "webgpu", allowFallbackAdapter: true, canvas: makeCanvas(), createCanvas: () => makeCanvas() });
    assert.equal(allowed.backend, "webgl2", "the allowed adapter still fails at requestDevice here");
    allowed.renderer.dispose();
  } finally {
    if (previous) Object.defineProperty(globalThis, "navigator", previous); else delete globalThis.navigator;
  }
});

test("a canvas claimed by a failed webgpu boot is replaced in the document by the fallback canvas", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const device = { queue: {}, addEventListener() {}, destroy() {} };
  const adapter = { info: { isFallbackAdapter: false }, requestDevice: async () => device };
  Object.defineProperty(globalThis, "navigator",
    { value: { gpu: { requestAdapter: async () => adapter, getPreferredCanvasFormat: () => "bgra8unorm" } }, configurable: true });

  const realUsage = globalThis.GPUTextureUsage;

  globalThis.GPUTextureUsage = { RENDER_ATTACHMENT: 16, COPY_SRC: 1 };

  try {
    const parent = { replaced: null };
    const page = Object.assign(makeCanvas(), { id: "canvas", className: "game", style: { cssText: "width:1px" }, tabIndex: 0, parentNode: parent });
    page.getAttribute = () => "0";

    const real = { attributes: [{ name: "id", value: "canvas" }, { name: "aria-label", value: "the game" }, { name: "data-level", value: "3" },
      { name: "width", value: "720" }], parentNode: parent };
    page.replaceWith = (next) => { parent.replaced = next; };

    page.getContext = (kind) => (kind === "webgpu" ? { configure() { throw new Error("configure failed"); } } : null);

    const boot = await createRendererFor({ preferred: "webgpu", canvas: page, createCanvas: () => Object.assign(makeCanvas(), { style: {} }) });
    assert.equal(boot.backend, "webgl2");
    assert.notEqual(boot.canvas, page);
    assert.equal(parent.replaced, boot.canvas, "the fresh canvas takes the claimed canvas's place");
    assert.equal(boot.canvas.id, "canvas");
    assert.equal(boot.canvas.className, "game");
    assert.equal(boot.canvas.style.cssText, "width:1px");
    boot.renderer.dispose();

    // a real element carries every attribute over, its size aside
    const copied = {};

    real.replaceWith = page.replaceWith;
    real.getContext = page.getContext;

    const fresh = () => Object.assign(makeCanvas(), { style: {}, setAttribute: (name, value) => { copied[name] = value; } });
    const again = await createRendererFor({ preferred: "webgpu", canvas: Object.assign(makeCanvas(), real), createCanvas: fresh });

    assert.deepEqual(copied, { id: "canvas", "aria-label": "the game", "data-level": "3" });
    again.renderer.dispose();
  } finally {
    if (previous) Object.defineProperty(globalThis, "navigator", previous); else delete globalThis.navigator;
    globalThis.GPUTextureUsage = realUsage;
  }
});

test("createRendererFor strict mode does not fall back", async () => {
  await assert.rejects(
    () => createRendererFor({ preferred: "webgpu", strict: true, canvas: makeCanvas(), createCanvas: () => makeCanvas() }),
    Error,
  );
});

test("createRendererFor timeout abandons a stalled boot", async () => {
  const canvas = makeCanvas();

  // a device whose init never resolves
  const boot = await createRendererFor({
    preferred: "webgpu",
    canvas,
    createCanvas: () => makeCanvas(),
    timeout: 5,
    device: { queue: {}, addEventListener: () => {} },
  });
  assert.equal(boot.backend, "webgl2");
  boot.renderer.dispose();
});

test("a fallback keeps why each earlier backend failed, and the renderer it settles on reports it", async () => {
  const warn = console.warn;

  console.warn = () => {};

  try {
    const boot = await createRendererFor({ preferred: "webgpu", canvas: makeCanvas(), createCanvas: () => makeCanvas() });
    assert.equal(boot.failures.length, 1);
    assert.equal(boot.failures[0].backend, "webgpu");

    const r = boot.renderer.reports.find((x) => x.code === "fallback");
    assert.equal(r.kind, "fallback");
    assert.equal(r.detail.from, "webgpu");
    assert.equal(r.detail.to, "webgl2");
    boot.renderer.dispose();
  } finally { console.warn = warn; }
});