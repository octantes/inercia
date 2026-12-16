// a white wall on a sunlit red floor, edge-on to the sun, with bounce light on and off; samples the wall low down

import { createRendererFor } from "../../services/render/startup.js";
import { createScene } from "../../systems/scene.js";
import { createLighting } from "../../systems/lights.js";
import { cubeData, aimedCamera, frames } from "./testkit.js";

// boot, build the scene, draw both ways, read back the wall probe's rgb
export default async function ({ canvas, params }) {
  const preferred = params.get("backend") ?? "webgl2";

  if (preferred === "webgpu") {
    const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
    if (!adapter) return { skipped: "no webgpu adapter" };
  }

  const { renderer, backend } = await createRendererFor({ canvas, preferred, strict: true, allowFallbackAdapter: true, timeout: 8000, ambientOcclusion: false });
  await renderer.ready;

  const scene = createScene();
  const lighting = createLighting();
  lighting.setAmbient([1, 1, 1], 0.05);

  // the sun travels down and along -z, so the wall's +x face gets none of it directly
  lighting.setDirectional([0, -1, -0.3], [1, 1, 1], 3, { castShadow: true, shadowSize: 5 });
  const mesh = renderer.createMesh(cubeData(1));
  const red = renderer.createMaterial({ color: [0.8, 0.1, 0.1, 1], roughness: 1 });
  const white = renderer.createMaterial({ color: [0.9, 0.9, 0.9, 1], roughness: 1 });

  // the kit cube spans -1..1: the floor's top is at -0.9, the wall's +x face at -0.9
  scene.createEntity({ id: "floor", position: [0, -1, 0], scale: [6, 0.1, 6], mesh, material: red });
  scene.createEntity({ id: "wall", position: [-1, 0.1, 0], scale: [0.1, 1, 2], mesh, material: white });
  const camera = aimedCamera(canvas, [2, 0.5, 0], [-0.9, -0.3, 0], 50);

  // project a world point to a pixel
  const toPixel = (p, w, h) => {
    const v = camera.viewMatrix, m = camera.projectionMatrix;
    const view = [0, 1, 2, 3].map((r) => v[r] * p[0] + v[4 + r] * p[1] + v[8 + r] * p[2] + v[12 + r]);
    const e = [0, 1, 2, 3].map((r) => m[r] * view[0] + m[4 + r] * view[1] + m[8 + r] * view[2] + m[12 + r] * view[3]);
    return [Math.floor(((e[0] / e[3] + 1) / 2) * w), Math.floor(((1 - e[1] / e[3]) / 2) * h)];
  };
  const out = { backend };

  for (const [name, on] of [["on", true], ["off", false]]) {
    renderer.setBounceLight(on);

    let frame = null;

    for (let i = 0; i < 3; i += 1) {
      renderer.render(scene.buildDrawList(camera), camera, lighting.getRenderData());
      if (i === 2) frame = await renderer.readPixels();
      await frames(1);
    }

    const [x, y] = toPixel([-0.9, -0.6, 0], frame.width, frame.height);
    const o = (y * frame.width + x) * 4;
    out[name] = Array.from(frame.pixels.subarray(o, o + 3));
  }

  return out;
}