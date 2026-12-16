// runs a compute kernel on webgpu and the cpu, anchors a dom element, and registers the service worker, reporting each

import { createCompute } from "../../services/render/compute.js";
import { createOffline } from "../../services/webapi/offline.js";
import { createDomOverlay } from "../../services/screen/domui.js";
import { createCamera } from "../../systems/camera.js";

// the same kernel on both backends
const KERNEL = {
  inputs: ["x", "y"],
  wgsl: "fn kernel(i: u32) { out[i] = params.values.x * x[i] + y[i] * y[i]; }",
  cpu: (i, { x, y }, out, v) => { out[i] = v[0] * x[i] + y[i] * y[i]; },
};

// run every stage
export default async function () {
  const out = {};
  const n = 1000;
  const x = new Float32Array(n).map((_, i) => i * 0.5);
  const y = new Float32Array(n).map((_, i) => (i % 7) - 3);
  const gpu = createCompute();
  out.gpuBackend = await gpu.ready;

  const cpu = createCompute({ prefer: "cpu" });
  await cpu.ready;

  const a = await gpu.kernel(KERNEL).run({ x, y }, n, [3]);
  const b = await cpu.kernel(KERNEL).run({ x, y }, n, [3]);
  out.length = a.length;
  out.maxDiff = a.reduce((m, v, i) => Math.max(m, Math.abs(v - b[i])), 0);
  out.sample = [a[0], a[1], a[999]];
  out.gpuRuns = gpu.stats().gpuRuns;

  gpu.dispose();

  const overlay = createDomOverlay({ parent: document.body });
  const tag = overlay.add(document.createElement("div"), { anchor: [0, 0, -5] });
  tag.textContent = "tag";

  const camera = createCamera({ position: [0, 0, 0], aspect: 2 });
  camera.update();
  out.placed = overlay.layout(camera, 800, 400);
  out.transform = tag.style.transform;

  overlay.dispose();

  const offline = createOffline({ script: "/tests/chrome/worker.js", scope: "/tests/chrome/" });
  const registration = await offline.ready;
  out.swState = offline.state;
  out.swScope = registration?.scope ?? null;
  await registration?.unregister?.();
  return out;
}