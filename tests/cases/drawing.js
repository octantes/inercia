// draws an unlit red cube filling the centre with the backend named by ?backend=, reporting what booted

import { createRendererFor } from "../../services/render/startup.js";
import { cubeData, aimedCamera, frames, sample } from "./testkit.js";

// boot the backend, draw one unlit cube, report counts
export default async function ({ canvas, params }) {
  const preferred = params.get("backend") ?? "webgl2";

  if (preferred === "webgpu") {
    const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
    if (!adapter) return { skipped: "no webgpu adapter" };
  }

  const { renderer, backend } = await createRendererFor({ canvas, preferred, strict: true, allowFallbackAdapter: true, timeout: 8000 });
  await renderer.ready;

  const mesh = renderer.createMesh(cubeData(1));
  const material = renderer.createMaterial({ mode: "unlit", color: [1, 0, 0, 1] });
  const camera = aimedCamera(canvas, [0, 0, 2.2]);

  let counts = null;

  for (let i = 0; i < 2; i += 1) {
    counts = renderer.render([{ mesh, material, modelMatrix: null }], camera, null);
    await frames(1);
  }

  counts = renderer.render([{ mesh, material, modelMatrix: null }], camera, null);

  const frame = await renderer.readPixels();

  await frames(2);

  return { backend, counts, lost: renderer.isLost(), centre: sample(frame) };
}