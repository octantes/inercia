// a box on a slab under ambient light only, occlusion on and off, to the canvas and a target; samples the floor

import { createRendererFor } from "../../services/render/startup.js";
import { createScene } from "../../systems/scene.js";
import { createLighting } from "../../systems/lights.js";
import { cubeData, aimedCamera, frames } from "./testkit.js";

// luminance of the pixel at a fraction of the frame; readback is top-down for the canvas and targets alike
function lum(frame, fx, fy) {
  const x = Math.floor(frame.width * fx), y = Math.floor(frame.height * fy);
  const o = (y * frame.width + x) * 4;
  return 0.2126 * frame.pixels[o] + 0.7152 * frame.pixels[o + 1] + 0.0722 * frame.pixels[o + 2];
}

// boot, build the scene, draw four ways, read back two probes from each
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
  lighting.setAmbient([1, 1, 1], 1);
  lighting.setDirectional([0, -1, 0], [1, 1, 1], 0);

  const mesh = renderer.createMesh(cubeData(1));
  const grey = renderer.createMaterial({ color: [0.7, 0.7, 0.7, 1], roughness: 1 });
  scene.createEntity({ id: "ground", position: [0, -1, 0], scale: [6, 0.1, 6], mesh, material: grey });

  // the kit cube spans -1..1, so the slab's top is at -0.9 and the box rests on it with a half extent of 0.3
  scene.createEntity({ id: "box", position: [0, -0.6, 0], scale: [0.3, 0.3, 0.3], mesh, material: grey });
  const camera = aimedCamera(canvas, [3, 2.5, 3], [0, -0.9, 0], 50);
  const target = renderer.createRenderTarget({ width: canvas.width, height: canvas.height });

  // draw a few frames one way and read the last back
  const draw = async (ao, toTarget) => {
    renderer.setAmbientOcclusion(ao);

    let frame = null;

    for (let i = 0; i < 3; i += 1) {
      renderer.render(scene.buildDrawList(camera), camera, lighting.getRenderData(), toTarget ? { target } : {});
      if (i === 2) frame = await renderer.readPixels(toTarget ? target : null);
      await frames(1);
    }

    return frame;
  };

  // project a world point to frame fractions
  const toFrame = (p) => {
    const v = camera.viewMatrix, m = camera.projectionMatrix;
    const view = [0, 1, 2, 3].map((r) => v[r] * p[0] + v[4 + r] * p[1] + v[8 + r] * p[2] + v[12 + r]);
    const e = [0, 1, 2, 3].map((r) => m[r] * view[0] + m[4 + r] * view[1] + m[8 + r] * view[2] + m[12 + r] * view[3]);
    return [(e[0] / e[3] + 1) / 2, (1 - e[1] / e[3]) / 2];
  };
  const contact = toFrame([0.35, -0.9, 0]), open = toFrame([-1.5, -0.9, 2]);
  const out = { backend, contact, open };

  for (const [name, ao, toTarget] of [["canvasOn", true, false], ["canvasOff", false, false], ["targetOn", true, true], ["targetOff", false, true]]) {
    const frame = await draw(ao, toTarget);
    out[name] = { contact: lum(frame, ...contact), open: lum(frame, ...open) };
  }

  return out;
}