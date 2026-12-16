// asks for webgpu where only a software adapter exists: the boot falls back to webgl2 on the page's own canvas and draws

import { createRendererFor } from "../../services/render/startup.js";
import { cubeData, aimedCamera, frames, sample } from "./testkit.js";

// boot preferring webgpu, draw a cube, report where it landed
export default async function ({ canvas }) {
  const boot = await createRendererFor({ canvas, preferred: "webgpu", timeout: 8000 });
  const { renderer } = boot;
  await renderer.ready;

  const mesh = renderer.createMesh(cubeData(1.5));
  const material = renderer.createMaterial({ mode: "unlit", color: [0.2, 0.9, 0.4, 1] });
  const camera = aimedCamera(canvas);

  let frame = null;

  for (let i = 0; i < 3; i += 1) {
    renderer.render([{ mesh, material }], camera, null);
    if (i === 2) frame = await renderer.readPixels();
    await frames(1);
  }

  return { backend: boot.backend, fallback: boot.fallback, failures: boot.failures.map((f) => f.backend),
    sameCanvas: boot.canvas === canvas && document.body.contains(canvas), center: sample(frame) };
}