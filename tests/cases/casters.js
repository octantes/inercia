// a box outside the view shades floor inside it: the caster list keeps the shadow the culled draw list would lose

import { createRendererFor } from "../../services/render/startup.js";
import { createScene } from "../../systems/scene.js";
import { createLighting } from "../../systems/lights.js";
import { cubeData, aimedCamera, frames } from "./testkit.js";

// mean luminance of the frame's middle
function middle(frame) {
  let sum = 0, n = 0;

  for (let y = Math.floor(frame.height * 0.4); y < frame.height * 0.6; y += 2) {
    for (let x = Math.floor(frame.width * 0.4); x < frame.width * 0.6; x += 2) {
      const o = (y * frame.width + x) * 4;
      sum += 0.2126 * frame.pixels[o] + 0.7152 * frame.pixels[o + 1] + 0.0722 * frame.pixels[o + 2];
      n += 1;
    }
  }

  return sum / n;
}

// draw the culled list with and without the caster list, read the floor where the shadow falls
export default async function ({ canvas }) {
  const { renderer, backend } = await createRendererFor({ canvas, preferred: "webgl2", strict: true });
  await renderer.ready;

  const scene = createScene();
  const lighting = createLighting();
  lighting.setAmbient([1, 1, 1], 0.05);
  lighting.setDirectional([1, -1, 0], [1, 1, 1], 3, { castShadow: true, shadowSize: 10 });

  const mesh = renderer.createMesh(cubeData(1));
  scene.createEntity({ id: "ground", position: [0, -1, 0], scale: [6, 0.1, 6], mesh,
    material: renderer.createMaterial({ color: [0.8, 0.8, 0.8, 1], roughness: 0.9 }) });
  scene.createEntity({ id: "box", position: [-1.5, 1, 0], scale: [0.6, 0.6, 0.6], mesh, material: renderer.createMaterial({ color: [0.9, 0.2, 0.2, 1] }) });
  scene.update(0);

  // a narrow view straight down on the shadow, with the box itself out of frame
  const camera = aimedCamera(canvas, [0.6, 3, 0.01], [0.6, -1, 0], 22);
  const list = scene.buildDrawList(camera);

  // the floor's brightness in one frame drawn with these casters
  const shade = async (casters) => {
    let frame = null;

    for (let i = 0; i < 3; i += 1) {
      renderer.render(list, camera, lighting.getRenderData(), casters ? { casters } : {});
      if (i === 2) frame = await renderer.readPixels();
      await frames(1);
    }

    return middle(frame);
  };
  const kept = await shade(scene.buildCasterList(camera.renderPosition ?? camera.position, 20));
  const lost = await shade(null);

  return { backend, drawn: list.length, kept, lost };
}