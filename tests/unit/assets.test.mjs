import test from "node:test";
import assert from "node:assert/strict";
import { createAssets } from "../../services/world/assets.js";
import { createRenderer } from "../../services/render/render.js";
import { makeWebGLCanvas as makeCanvas } from "./helpers.mjs";

function makeBitmap(w = 4, h = 4) {
  return { width: w, height: h, close: () => {} };
}

function makeFetch(blob = new Blob(["x"])) {
  return async (url, opts) => ({
    ok: true,
    status: 200,
    blob: async () => blob,
    json: async () => ({ ok: true }),
  });
}

test("assets returns expected shape", () => {
  const canvas = makeCanvas();
  const renderer = createRenderer({ canvas, backend: "webgl2" });
  const assets = createAssets({ renderer, fetch: makeFetch(), createImageBitmap: async () => makeBitmap() });
  assert.equal(typeof assets.load, "function");
  assert.equal(typeof assets.loadTexture, "function");
  assert.equal(typeof assets.loadJson, "function");
  assert.equal(typeof assets.release, "function");
  assert.equal(typeof assets.dispose, "function");
  assert.equal(typeof assets.stats, "function");
});

test("load deduplicates in-flight", async () => {
  const canvas = makeCanvas();
  const renderer = createRenderer({ canvas, backend: "webgl2" });

  let calls = 0;

  const assets = createAssets({ renderer, fetch: makeFetch(), createImageBitmap: async () => makeBitmap() });
  const loader = async () => { calls++; await new Promise((r) => setTimeout(r, 10)); return 42; };
  const p1 = assets.load("k", loader);
  const p2 = assets.load("k", loader);
  const [a, b] = await Promise.all([p1, p2]);
  assert.equal(a, 42);
  assert.equal(b, 42);
  assert.equal(calls, 1);
  assets.dispose();
});

test("load caches resolved", async () => {
  const canvas = makeCanvas();
  const renderer = createRenderer({ canvas, backend: "webgl2" });
  const assets = createAssets({ renderer, fetch: makeFetch(), createImageBitmap: async () => makeBitmap() });

  let calls = 0;

  const loader = async () => { calls++; return 7; };
  const a = await assets.load("k", loader);
  const b = await assets.load("k", loader);
  assert.equal(a, 7);
  assert.equal(b, 7);
  assert.equal(calls, 1);
  assert.equal(assets.stats().cached, 1);
  assets.dispose();
});

test("load evicts on failure and retries", async () => {
  const canvas = makeCanvas();
  const renderer = createRenderer({ canvas, backend: "webgl2" });
  const assets = createAssets({ renderer, fetch: makeFetch(), createImageBitmap: async () => makeBitmap() });

  let calls = 0;

  const loader = async () => { calls++; if (calls === 1) throw new Error("boom"); return 9; };
  await assert.rejects(assets.load("k", loader), /boom/);
  assert.equal(assets.stats().cached, 0);

  const v = await assets.load("k", loader);
  assert.equal(v, 9);
  assert.equal(calls, 2);
  assets.dispose();
});

test("abort rejects caller but others continue", async () => {
  const canvas = makeCanvas();
  const renderer = createRenderer({ canvas, backend: "webgl2" });
  const assets = createAssets({ renderer, fetch: makeFetch(), createImageBitmap: async () => makeBitmap() });
  const ac = new AbortController();
  const loader = async ({ signal }) => {
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, 50);
      signal.addEventListener("abort", () => { clearTimeout(t); reject(new DOMException("Aborted", "AbortError")); }, { once: true });
    });
    return 1;
  };
  const p1 = assets.load("k", loader, { signal: ac.signal });
  const p2 = assets.load("k", loader);
  ac.abort();
  await assert.rejects(p1, /Abort/);

  const v = await p2;
  assert.equal(v, 1);
  assets.dispose();
});

test("abort all waiters aborts underlying", async () => {
  const canvas = makeCanvas();
  const renderer = createRenderer({ canvas, backend: "webgl2" });
  const assets = createAssets({ renderer, fetch: makeFetch(), createImageBitmap: async () => makeBitmap() });
  const ac1 = new AbortController();
  const ac2 = new AbortController();

  let aborted = false;

  const loader = async ({ signal }) => {
    await new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => { aborted = true; reject(new DOMException("Aborted", "AbortError")); }, { once: true });
    });
  };
  const p1 = assets.load("k", loader, { signal: ac1.signal });
  const p2 = assets.load("k", loader, { signal: ac2.signal });

  ac1.abort();
  ac2.abort();
  await assert.rejects(p1, /Abort/);
  await assert.rejects(p2, /Abort/);
  assert.equal(aborted, true);
  assets.dispose();
});

test("loadTexture decodes and uploads", async () => {
  const canvas = makeCanvas();
  const renderer = createRenderer({ canvas, backend: "webgl2" });
  const bitmap = makeBitmap(2, 3);

  let flipped = null;

  const assets = createAssets({
    renderer,
    fetch: makeFetch(),
    createImageBitmap: async (blob, opts) => { flipped = opts; return bitmap; },
  });
  const tex = await assets.loadTexture("http://example.com/a.png");
  assert.equal(tex.width, 2);
  assert.equal(tex.height, 3);
  assert.equal(flipped, undefined);                                 // no flip; backend handles Y-flip per API
  assert.equal(assets.stats().cached, 1);
  assets.dispose();
});

test("loadTexture keys by sampler", async () => {
  const canvas = makeCanvas();
  const renderer = createRenderer({ canvas, backend: "webgl2" });
  const assets = createAssets({ renderer, fetch: makeFetch(), createImageBitmap: async () => makeBitmap() });
  const t1 = await assets.loadTexture("u.png", { filter: "linear" });
  const t2 = await assets.loadTexture("u.png", { filter: "nearest" });
  assert.notEqual(t1, t2);
  assert.equal(assets.stats().cached, 2);
  assets.dispose();
});

test("loadBinary returns ArrayBuffer", async () => {
  const canvas = makeCanvas();
  const renderer = createRenderer({ canvas, backend: "webgl2" });
  const assets = createAssets({ renderer, fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) }),
    createImageBitmap: async () => makeBitmap() });
  const buf = await assets.loadBinary("http://example.com/data.bin");

  assert.ok(buf instanceof ArrayBuffer);
  assert.equal(buf.byteLength, 8);
  assets.dispose();
});

test("loadJson parses", async () => {
  const canvas = makeCanvas();
  const renderer = createRenderer({ canvas, backend: "webgl2" });
  const assets = createAssets({ renderer, fetch: async () => ({ ok: true, status: 200, json: async () => ({ hello: 1 }) }),
    createImageBitmap: async () => makeBitmap() });
  const j = await assets.loadJson("http://example.com/x.json");

  assert.equal(j.hello, 1);
  assets.dispose();
});

test("release evicts and disposes", async () => {
  const canvas = makeCanvas();
  const renderer = createRenderer({ canvas, backend: "webgl2" });
  const assets = createAssets({ renderer, fetch: makeFetch(), createImageBitmap: async () => makeBitmap() });
  const tex = await assets.loadTexture("r.png");
  const origDispose = tex.dispose;

  let disposed = false;
  tex.dispose = () => { disposed = true; origDispose(); };

  // re-cache with wrapped? Instead test via release on key
  assets.release("r.png|linear|repeat");
  assert.equal(disposed, true);
  assert.equal(assets.stats().cached, 0);
  assets.dispose();
});

test("refcount: single release disposes", async () => {
  const canvas = makeCanvas();
  const renderer = createRenderer({ canvas, backend: "webgl2" });
  const assets = createAssets({ renderer, fetch: makeFetch(), createImageBitmap: async () => makeBitmap() });
  const tex = await assets.loadTexture("rc.png");

  let disposed = false;
  tex.dispose = () => { disposed = true; };

  assets.release("rc.png|linear|repeat");
  assert.equal(disposed, true);
  assert.equal(assets.stats().cached, 0);
  assets.dispose();
});

test("refcount: shared handle survives partial release", async () => {
  const canvas = makeCanvas();
  const renderer = createRenderer({ canvas, backend: "webgl2" });
  const assets = createAssets({ renderer, fetch: makeFetch(), createImageBitmap: async () => makeBitmap() });
  const tex1 = await assets.loadTexture("shared.png");
  const tex2 = await assets.loadTexture("shared.png");            // deduped, same handle
  assert.equal(tex1, tex2);

  let disposed = false;
  tex1.dispose = () => { disposed = true; };

  assets.release("shared.png|linear|repeat");                     // retainCount 2 -> 1, not disposed
  assert.equal(disposed, false);
  assert.equal(assets.stats().cached, 1);
  assets.release("shared.png|linear|repeat");                     // retainCount 1 -> 0, disposed
  assert.equal(disposed, true);
  assert.equal(assets.stats().cached, 0);
  assets.dispose();
});

test("dispose aborts in-flight and disposes cached", async () => {
  const canvas = makeCanvas();
  const renderer = createRenderer({ canvas, backend: "webgl2" });
  const assets = createAssets({ renderer, fetch: makeFetch(), createImageBitmap: async () => makeBitmap() });
  const p = assets.loadTexture("d.png");
  assets.dispose();
  await assert.rejects(p, /disposed|Abort/);
});

test("disposed assets reject load", async () => {
  const canvas = makeCanvas();
  const renderer = createRenderer({ canvas, backend: "webgl2" });
  const assets = createAssets({ renderer, fetch: makeFetch(), createImageBitmap: async () => makeBitmap() });
  assets.dispose();
  await assert.rejects(assets.load("k", async () => 1), /disposed/);
});

test("load validates args", () => {
  const canvas = makeCanvas();
  const renderer = createRenderer({ canvas, backend: "webgl2" });
  const assets = createAssets({ renderer, fetch: makeFetch(), createImageBitmap: async () => makeBitmap() });
  assert.throws(() => assets.load("", async () => 1), TypeError);
  assert.throws(() => assets.load("k", "notfn"), TypeError);
  assets.dispose();
});

test("mid-flight disposal closes bitmap", async () => {
  const canvas = makeCanvas();
  const renderer = createRenderer({ canvas, backend: "webgl2" });

  let closed = false;

  const bitmap = { width: 2, height: 2, close: () => { closed = true; } };
  const assets = createAssets({
    renderer,
    fetch: makeFetch(),
    createImageBitmap: async () => {
      await new Promise((r) => setTimeout(r, 20));
      return bitmap;
    },
  });
  const p = assets.loadTexture("m.png");

  // dispose during decode
  setTimeout(() => assets.dispose(), 5);
  await assert.rejects(p, /disposed|Abort/);

  // wait for decode to finish and bitmap cleanup to run
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(closed, true);
  assets.dispose();
});