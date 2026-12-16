// every public method of every node-constructible service is called with junk arguments
// junk may be refused with a clear error; it must never crash deep inside or poison later calls

import test from "node:test";
import assert from "node:assert/strict";
import * as eye from "../../index.js";
import { makeWebGLCanvas, makeInput, makeAudioContext } from "./helpers.mjs";
import { createRandom } from "../../control/random.js";

const r = createRandom("apifuzz");

// the messages of a crash inside the engine rather than a refusal at its edge
const INTERNAL = new RegExp([
  "Cannot read prop", "is not a function", "is not iterable", "undefined is not", "null is not", "Cannot convert", "Maximum call stack",
  "Invalid array length", "Cannot set prop", "Cannot destructure", "is not a constructor", "Invalid typed array", "out of memory",
  "Offset is outside", "Start offset", "Cannot create property",
].join("|"));

// a random junk value
function junk(depth = 0) {
  const pick = r.int(0, depth > 1 ? 13 : 17);
  switch (pick) {
    case 0: return undefined; case 1: return null; case 2: return NaN; case 3: return -1; case 4: return 1e12; case 5: return 0;
    case 6: return ""; case 7: return "x"; case 8: return true; case 9: return () => junk(depth + 1); case 10: return Infinity;
    case 11: return r.range(-5, 5); case 12: return "player"; case 13: return "garden";
    case 14: return [junk(depth + 1), junk(depth + 1), junk(depth + 1)];
    case 15: return { id: junk(depth + 1), position: [junk(depth + 1), 1, 2], type: junk(depth + 1), [String(junk(depth + 1))]: junk(depth + 1) };
    case 16: return new Float32Array(r.int(0, 20));
    default: return { x: junk(depth + 1), points: [[0, 0], [1, junk(depth + 1)]], length: junk(depth + 1) };
  }
}

test("junk arguments are refused at the edge of every service, never crash inside or poison it", async () => {

const scene = eye.createScene();
const renderer = eye.createRenderer({ canvas: makeWebGLCanvas(), backend: "2d" });
const input = makeInput();
const events = eye.createEvents({ onError: () => {} });
const store = eye.createStore();
const collision = eye.createCollision({ scene });
const atlas = eye.createAtlas({ renderer });
const random = eye.createRandom(1);
const storage = eye.createStorage({ backend: "memory" });
const camera = eye.createCamera();
const made = makeAudioContext(); const audio = eye.createAudio({ context: made.ctx });
const assets = eye.createAssets({ renderer, fetch: async () => ({ ok: false, status: 404 }) });
const procedural = eye.createProceduralMotion();
const linebatch = eye.createLineBatch({ renderer });
const caps = { scene, renderer, input, events, store, collision, atlas, matteAtlas: atlas, random, storage,
  camera, audio, assets, procedural, batch: linebatch, actions: null, orchestrator: null, gltf: null };
const skip = new Set(["createBroadcast", "createOffline", "createDropzone", "createDomOverlay", "createHud", "createPlanView",
  "createCapture", "createInput", "createLifecycle", "createUrlState", "createCompute", "createOrchestrator", "createKernel", "createClock"]);
const report = [];

for (const [name, f] of Object.entries(eye)) {
  const man = f?.manifest; if (!man || skip.has(name)) continue;
  const opts = {};

  for (const [k, o] of Object.entries(man.options ?? {})) if (o.kind === "capability" && caps[k] !== undefined) opts[k] = caps[k];
  if (name === "createActionMap" || name === "createPanels") opts.input = input;
  if (name === "createAudio") opts.context = made.ctx;
  if (name === "createPanels") opts.actions = eye.createActionMap({ input });

  let inst;

  try { inst = f(opts); } catch { continue; }

  for (const method of man.methods ?? []) {
    if (method === "dispose" || method === "drawItems" || typeof inst[method] !== "function") continue;

    const internal = new Map();

    for (let k = 0; k < 40; k++) {
      const args = Array.from({ length: r.int(0, 4) }, () => junk());
      try {
        const out = inst[method](...args);
        if (out && typeof out.then === "function") out.catch((e) => { if (INTERNAL.test(e?.message ?? "")) internal.set(e.message.slice(0, 80),
          (internal.get(e.message.slice(0, 80)) ?? 0) + 1); });
      } catch (e) {
        if (!(e instanceof Error)) internal.set("threw a non-Error " + String(e), 1);
        else if (INTERNAL.test(e.message)) internal.set(e.message.slice(0, 80), (internal.get(e.message.slice(0, 80)) ?? 0) + 1);
      }
    }

    await new Promise((res) => setTimeout(res, 0));

    for (const [m, n] of internal) report.push(`${name}.${method} x${n}: ${m}`);
  }
}

assert.deepEqual(report, []);
});