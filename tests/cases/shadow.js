// a lit ground slab with a cube above it under one shadow-casting directional light; samples lit, shadowed and cube pixels

import { createRendererFor } from "../../services/render/startup.js";
import { createScene } from "../../systems/scene.js";
import { createLighting } from "../../systems/lights.js";
import { cubeData, aimedCamera, frames } from "./testkit.js";

// luminance of the pixel at a fraction of the frame
function lum(frame, fx, fy) {
  const x = Math.floor(frame.width * fx), y = Math.floor(frame.height * fy);
  const o = (y * frame.width + x) * 4;
  return { l: 0.2126 * frame.pixels[o] + 0.7152 * frame.pixels[o + 1] + 0.0722 * frame.pixels[o + 2], px: Array.from(frame.pixels.subarray(o, o + 4)) };
}

// boot, build the scene, draw, read back three probes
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
  lighting.setAmbient([1, 1, 1], 0.05);
  lighting.setDirectional([1, -1, 0], [1, 1, 1], 3, { castShadow: true, shadowSize: 10 });

  const mesh = renderer.createMesh(cubeData(1));
  const ground = renderer.createMaterial({ color: [0.8, 0.8, 0.8, 1], roughness: 0.9 });
  const box = renderer.createMaterial({ color: [0.9, 0.2, 0.2, 1], roughness: 0.6 });
  scene.createEntity({ id: "ground", position: [0, -1, 0], scale: [6, 0.1, 6], mesh, material: ground });
  scene.createEntity({ id: "box", position: [-1.5, 1, 0], scale: [0.6, 0.6, 0.6], mesh, material: box });

  const camera = aimedCamera(canvas, [0, 6, 0.01], [0, 0, 0], 60);

  let frame = null;

  for (let i = 0; i < 3; i += 1) {
    renderer.render(scene.buildDrawList(camera), camera, lighting.getRenderData());
    if (i === 2) frame = await renderer.readPixels();
    await frames(1);
  }

  // project world points to frame fractions using the camera matrices
  const toFrame = (p) => {
    const v = camera.viewMatrix, m = camera.projectionMatrix;
    const e = [0, 0, 0, 0];
    const w = [p[0], p[1], p[2], 1];
    const view = [0, 1, 2, 3].map((r) => v[r] * w[0] + v[4 + r] * w[1] + v[8 + r] * w[2] + v[12 + r] * w[3]);
    for (let r = 0; r < 4; r += 1) e[r] = m[r] * view[0] + m[4 + r] * view[1] + m[8 + r] * view[2] + m[12 + r] * view[3];
    return [(e[0] / e[3] + 1) / 2, (1 - e[1] / e[3]) / 2];
  };
  const probe = (p) => { const [fx, fy] = toFrame(p); return lum(frame, fx, fy); };

  return { backend, cube: probe([-1.5, 1.6, 0]), shadow: probe([0.4, -0.9, 0]), open: probe([2.8, -0.9, 0]) };
}