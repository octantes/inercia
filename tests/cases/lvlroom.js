// stands a camera inside a built layout room and samples wall, floor and ceiling pixels on the named backend

import { createRendererFor } from "../../services/render/startup.js";
import { createScene } from "../../systems/scene.js";
import { createLighting } from "../../systems/lights.js";
import { createLevelBuilder } from "../../services/world/levels.js";
import { aimedCamera, frames } from "./testkit.js";

// luminance at a fraction of the frame
function lum(frame, fx, fy) {
  const o = (Math.floor(frame.height * fy) * frame.width + Math.floor(frame.width * fx)) * 4;
  return Math.round(0.2126 * frame.pixels[o] + 0.7152 * frame.pixels[o + 1] + 0.0722 * frame.pixels[o + 2]);
}

// build a room, look at a wall, read the frame back
export default async function ({ canvas, params }) {
  const preferred = params.get("backend") ?? "webgl2";

  if (preferred === "webgpu") {
    const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
    if (!adapter) return { skipped: "no webgpu adapter" };
  }

  const { renderer, backend } = await createRendererFor({ canvas, preferred, strict: true, allowFallbackAdapter: true, timeout: 8000 });
  await renderer.ready;

  const scene = createScene();
  const lighting = createLighting();
  lighting.setAmbient([1, 1, 1], 0.35);
  lighting.setDirectional([0.3, -1, 0.2], [1, 1, 1], 1.5);

  const builder = createLevelBuilder({ scene, renderer });
  builder.buildLayout([{ points: [[0, 0], [6, 0], [6, 6], [0, 6]] }], { id: "room" });
  scene.update(0);

  const camera = aimedCamera(canvas, [1, 1.5, 3], [6, 1.5, 3], 90);

  let frame = null;

  for (let i = 0; i < 3; i += 1) {
    renderer.render(scene.buildDrawList(camera), camera, lighting.getRenderData());
    if (i === 2) frame = await renderer.readPixels();
    await frames(1);
  }

  return { backend, wall: lum(frame, 0.5, 0.5), floor: lum(frame, 0.5, 0.95), ceiling: lum(frame, 0.5, 0.05), left: lum(frame, 0.02, 0.5) };
}