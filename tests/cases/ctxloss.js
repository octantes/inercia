// loses the webgl2 context on purpose: the renderer reports it and stops drawing, then comes back with every handle working

import { createRenderer } from "../../services/render/render.js";
import { cubeData, aimedCamera, frames } from "./testkit.js";

// draw, lose the context, then draw again
export default async function ({ canvas }) {
  const renderer = createRenderer({ canvas, backend: "webgl2" });
  const mesh = renderer.createMesh(cubeData(1));
  const material = renderer.createMaterial({ mode: "unlit", color: [0, 1, 0, 1] });
  const camera = aimedCamera(canvas);
  const before = renderer.render([{ mesh, material }], camera, null);
  const gl = canvas.getContext("webgl2");
  const ext = gl.getExtension("WEBGL_lose_context");
  if (!ext) return { skipped: "no WEBGL_lose_context" };

  const lost = Promise.race([renderer.lost.then(() => true), new Promise((r) => setTimeout(() => r(false), 3000))]);

  ext.loseContext();

  const reported = await lost;

  await frames(1);

  const after = renderer.render([{ mesh, material }], camera, null);
  const isLost = renderer.isLost();

  // the context comes back: the same mesh and material draw the same frame
  const restored = new Promise((r) => { renderer.onRestored(() => r(true)); setTimeout(() => r(false), 5000); });

  ext.restoreContext();

  const back = await restored;

  let again = null, frame = null;

  for (let i = 0; i < 3; i += 1) {
    again = renderer.render([{ mesh, material }], camera, null);
    if (i === 2) frame = await renderer.readPixels();
    await frames(1);
  }

  const c = frame ? (Math.floor(frame.height / 2) * frame.width + Math.floor(frame.width / 2)) * 4 : 0;
  const stats = renderer.stats();

  return { before, after, reported, isLost, back, again, centre: frame ? Array.from(frame.pixels.subarray(c, c + 3)) : null,
    restores: stats.restores, restoreErrors: stats.restoreErrors };
}